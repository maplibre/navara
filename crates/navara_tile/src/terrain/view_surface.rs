use bevy_ecs::prelude::*;
use navara_buffer_store::BufferStore;
use navara_camera::{CameraController, CameraMarker};
use navara_core::{CRS, Extent, LngLat, Radians, Ray, WGS84_64, ray_ellipsoid};
use navara_event_store::EventStore;
use navara_math::{FloatType, Transform, Vec3};
use navara_tile_component::{
    TerrainExaggeration, TerrainTileQuadtree, TileHandle, TileMeshMarker,
    TileTerrainDataRequesterQuery, compute_terrain_height_by_tile_handle,
    terrain_tile_with_mesh_at,
};
use std::f64::consts::{PI, TAU};

use super::system::landed_terrain_extents;

/// Where the view ray meets the drawn surface.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SurfaceHit {
    /// Distance (meters) from the camera.
    pub distance: FloatType,
    /// Latitude (radians) of the point the distance is measured to.
    pub latitude: FloatType,
    /// Height (meters above the ellipsoid) of the surface met.
    pub(crate) height: FloatType,
    /// Whether the camera lies below that surface, and [`Self::distance`] is
    /// its depth from it.
    pub(crate) under_ground: bool,
}

/// The drawn surface at the center of the view, measured by
/// [`measure_view_surface`]; while a user's drag or tilt moves the camera,
/// the height of the one the motion started on.
#[derive(Resource, Default, Debug)]
pub struct ViewSurface {
    /// Where the view ray meets the drawn surface, or, while a drag or tilt
    /// moves the camera, the height held; `None` where it meets neither.
    pub hit: Option<SurfaceHit>,
    /// The camera pose and the exaggeration the last measurement of the
    /// drawn surface was made for.
    measured: Option<(Transform, TerrainExaggeration)>,
    /// How far the collision lift had moved that camera up
    /// ([`CameraController::lifted`]).
    measured_lift: FloatType,
    /// Bounds of the points the measurement read the ground at.
    read_extent: Option<ReadBounds>,
    /// The terrain tiles the measurement read.
    read_tiles: Vec<TileHandle>,
    /// The measurement passed over tiles whose heights it could not decode
    /// within its budget, and decoded others: the next frame measures again.
    incomplete: bool,
    /// Height (meters above the ellipsoid) of the drawn ground under the
    /// camera the last measurement was made for.
    measured_ground: FloatType,
    /// Whether the last measurement cut [`Self::hit`] short at the cap
    /// ([`MIN_DEPRESSION`]).
    capped: bool,
    /// The surface held while a gesture moves the camera.
    hold: Option<Hold>,
}

/// The surface held while a gesture moves the camera (see
/// [`measure_view_surface`]).
#[derive(Clone, Copy, Debug)]
struct Hold {
    /// The exaggeration it was measured with.
    exaggeration: TerrainExaggeration,
    /// The surface the motion started on, the collision lift of the camera
    /// it was measured for, and the height of the drawn ground under that
    /// camera; `None` while it waits for a settled measurement that meets one.
    start: Option<(SurfaceHit, FloatType, FloatType)>,
}

impl ViewSurface {
    /// Whether [`Self::hit`] is final for the camera and terrain as they
    /// are: `false` while the next frame measures again (see
    /// [`measure_view_surface`]), which no engine event announces, and for
    /// the whole of a gesture motion, also while its hold still waits for a
    /// settled measurement to take the height from, as the frame the motion
    /// ends in measures the drawn surface again and may move no camera.
    pub fn settled(&self) -> bool {
        !self.incomplete && self.hold.is_none()
    }

    /// Measures the drawn surface for `camera`, which the collision lift
    /// moved up by `lifted` in all, afresh.
    fn measure(
        &mut self,
        camera: &Transform,
        lifted: FloatType,
        kept: Option<FloatType>,
        mut ground: DrawnGround,
    ) {
        self.measured_ground = ground_under(camera, &mut ground);
        let hit = view_surface_hit(camera, kept, self.measured_ground, &mut ground);
        (self.hit, self.capped) = capped(camera, hit, self.measured_ground);
        self.measured = Some((*camera, ground.exaggeration));
        self.measured_lift = lifted;
        self.read_extent = ReadBounds::of(&ground.points);
        self.read_tiles = ground.tiles;
        self.incomplete = ground.passed_over && ground.decoded;
    }
}

/// Most a view ray may turn, and its origin move off the line of the one
/// before (meters), and still count as the same line.
const SAME_LINE_ANGLE: FloatType = 1e-5;
const SAME_LINE_OFFSET: FloatType = 1.;

impl ViewSurface {
    /// The distance along the view ray of `camera` to the crossing the last
    /// measurement found, when the camera has moved only along that ray (a
    /// zoom) and nothing else the crossing rests on changed: the march then
    /// looks for ground only before it, so the crossing cannot slip over a
    /// crest the march stepped across.
    fn kept_along(
        &self,
        camera: &Transform,
        exaggeration: TerrainExaggeration,
        tiles_changed: bool,
    ) -> Option<FloatType> {
        if self.incomplete || self.capped || tiles_changed {
            return None;
        }
        let (measured, measured_exaggeration) = self.measured?;
        if measured_exaggeration != exaggeration {
            return None;
        }
        let hit = self.hit.filter(|hit| !hit.under_ground)?;
        let along = hit.distance - moved_along(&measured, camera)?;
        (along > 0.).then_some(along)
    }
}

/// How far `camera` lies ahead of `from` along the view ray of `from`, when
/// both look along one line ([`SAME_LINE_ANGLE`], [`SAME_LINE_OFFSET`]).
fn moved_along(from: &Transform, camera: &Transform) -> Option<FloatType> {
    let from_dir = from.forward().try_normalize()?;
    let dir = camera.forward().try_normalize()?;
    if from_dir.dot(dir) < SAME_LINE_ANGLE.cos() {
        return None;
    }
    let offset = camera.translation - from.translation;
    let along = offset.dot(from_dir);
    ((offset - from_dir * along).length() <= SAME_LINE_OFFSET).then_some(along)
}

/// Growth of the distance between two samples of the march along the view
/// ray, from where the ray enters the highest ground the terrain can draw.
const MARCH_STEP: FloatType = 1.25;
/// Halvings of the step the ray crossed the ground in, leaving 1/32 of it:
/// far finer than the half zoom level draped lines are baked in steps of.
const BISECTIONS: usize = 5;
/// Most terrain tiles whose heights one measurement decodes into their height
/// cache; reading a tile whose cache is filled decodes nothing.
const MAX_DECODES: usize = 4;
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
/// decodes the heights of [`MAX_DECODES`] tiles at most. Past them, a tile
/// whose height cache is empty stands as its lowest ground, and the view is
/// measured again in the next frame, as long as the last measurement decoded
/// some tile: a still view reaches the drawn distance within a few frames.
///
/// Ground narrower than a step, about a quarter of its distance from the
/// camera, can lie between two samples: the march then measures to the ground
/// behind it (a 1.6 km wide ridge 12 km away is measured as the floor 24 km
/// away, one zoom level off). When the camera moved only along its view ray
/// (a wheel zoom) since a settled measurement that met the ground, and no
/// tile it read or the exaggeration changed, the march ends at the crossing
/// that measurement found: the samples shift with the camera, and would
/// otherwise step over that ridge in one frame and onto it in the next. Ground
/// nearer than that crossing is still met; past it, the march starts afresh.
///
/// Otherwise it measures again only when the camera moved, the exaggeration
/// changed, a terrain tile landed over a point the last measurement read, or a
/// tile it read lost its mesh, so a still view costs no height read. A height read
/// fills the tile's height cache without marking the quadtree or the buffer
/// store changed, so a measurement starts no traversal.
///
/// The distance is at most the camera's height above the drawn ground under it
/// (above the highest ground of the tile under it, while it lies above that),
/// or above the surface met where that is greater, over the sine of
/// [`MIN_DEPRESSION`]: a view nearer the horizon than that
/// angle measures to the point of the view ray at that distance instead of to
/// ground that lies ever farther, as on flat ground the distance then grows no
/// more as the camera tilts toward the horizon. While a gesture holds the
/// surface, the ground under the camera is taken as raised with the held
/// height.
///
/// While a user's drag or tilt moves the camera
/// ([`CameraController::gesture_moving`], from its first move until the
/// camera comes to rest), the surface keeps the height of the one the
/// motion started on, as measured for the camera of the frame before: the
/// distance is to where the view ray meets that height (the ellipsoid
/// offset to it), without reading the terrain, so ground the ray sweeps
/// across does not make it jump. From below that height the ray meets it
/// only where it rises to it, and a motion that started with the camera
/// below the drawn ground keeps the camera's depth below it, as at rest;
/// otherwise the ray meets nothing. The height rises and falls as the
/// collision lift has moved the camera since that measurement
/// ([`CameraController::lifted`]), as MapLibre raises the center elevation a
/// gesture holds, so a drag the lift carries over the slopes keeps its
/// distance; a commit of the lift into the camera's pose moves no camera and
/// leaves the height as it is. When that measurement met nothing, had not
/// settled or no longer stands (a tile landed over the points it read, or
/// lost its mesh, in the motion's first frame), and after an exaggeration
/// change, the surface is measured as at rest until a settled measurement
/// meets one, whose height it then keeps. The frame the motion ends measures
/// the drawn surface again; until then the surface is not
/// [settled](ViewSurface::settled).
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
    cameras: Query<(&Transform, Option<&CameraController>), With<CameraMarker>>,
) {
    let Some((camera, controller)) = cameras.iter().next() else {
        return;
    };
    let gesture_moving = controller.is_some_and(|controller| controller.gesture_moving);
    let lifted = controller.map_or(0., |controller| controller.lifted());
    let exaggeration = *exaggeration;
    let removed = removed_meshes.read().count() > 0;
    let tiles_changed = surface.read_extent.is_some_and(|read| {
        landed_terrain_extents(&qt, &events, &added_meshes, &meshes)
            .any(|landed| read.overlaps(&landed))
    }) || (removed
        && surface.read_tiles.iter().any(|&handle| {
            !qt.qt
                .get(handle)
                .is_some_and(|tile| tile.cached_mesh_handle.is_some() && !tile.upsampled)
        }));
    let qt = qt.bypass_change_detection();
    let buf = buf.bypass_change_detection();

    let released = if gesture_moving {
        let kept = surface
            .hold
            .is_some_and(|hold| hold.exaggeration == exaggeration);
        if !kept {
            // The measurement of the frame before the motion's first move,
            // which had none, while it stands for that frame's camera; after
            // an exaggeration change it was made with another.
            let standing = surface
                .measured
                .is_some_and(|(_, measured)| measured == exaggeration)
                && !surface.incomplete
                && !tiles_changed;
            surface.hold = Some(Hold {
                exaggeration,
                start: surface
                    .hit
                    .filter(|_| standing)
                    .map(|hit| (hit, surface.measured_lift, surface.measured_ground)),
            });
        }
        if let Some((start, start_lift, start_ground)) = surface.hold.and_then(|hold| hold.start) {
            let raised = lifted - start_lift;
            let held = held_hit(camera, &start, raised);
            surface.hit = capped(camera, held, start_ground + raised).0;
            return;
        }
        false
    } else {
        surface.hold.take().is_some()
    };

    let stale = released
        || surface.incomplete
        || surface.measured != Some((*camera, exaggeration))
        || tiles_changed;
    if stale {
        let kept = (!released && surface.hold.is_none())
            .then(|| surface.kept_along(camera, exaggeration, tiles_changed))
            .flatten();
        surface.measure(
            camera,
            lifted,
            kept,
            DrawnGround::new(qt, buf, &requesters, exaggeration),
        );
    }
    // A motion that waits holds the first surface a settled measurement meets.
    let surface = &mut *surface;
    if let Some(hold) = surface.hold.as_mut()
        && hold.start.is_none()
        && !surface.incomplete
        && let Some(hit) = surface.hit
    {
        hold.start = Some((hit, surface.measured_lift, surface.measured_ground));
        let raised = lifted - surface.measured_lift;
        let held = held_hit(camera, &hit, raised);
        surface.hit = capped(camera, held, surface.measured_ground + raised).0;
    }
}

/// The view ray's angle below the horizontal (radians) under which the
/// distance to the drawn surface stops growing: it is at most the camera's
/// height above the drawn ground (see [`capped`]) over the sine of this angle
/// (see [`measure_view_surface`]).
const MIN_DEPRESSION: FloatType = PI / 12.;
/// The least height (meters) of the camera above the ground under it that
/// the cap takes.
const MIN_CAP_CLEARANCE: FloatType = 1.;

/// Height (meters above the ellipsoid) of the drawn ground under `camera`, as
/// the march takes it ([`view_surface_hit`]): the highest ground of the tile
/// under the camera while the camera lies above it, so that no height is
/// read, and the height read under it otherwise.
fn ground_under(camera: &Transform, ground: &mut DrawnGround) -> FloatType {
    let lle = CRS::Geocentric.to_lle(WGS84_64, camera.transform_point(Vec3::ZERO), 0.);
    let nadir = LngLat::new(lle.lat.val(), lle.lng.val());
    match ground.tile_at(&nadir) {
        Some((_, _, highest)) if lle.height.val() >= highest => highest,
        _ => ground.height_at(&nadir),
    }
}

/// `hit` cut short at the cap ([`MIN_DEPRESSION`]) for `camera` above drawn
/// ground at `ground` (meters above the ellipsoid) under it, and whether it
/// was. A hit cut short measures to the point of the view ray at the cap, and
/// keeps the height of the surface met, which a gesture motion holds. The cap
/// takes the camera's height above that ground or above the surface met,
/// whichever is greater, so that a view down from a height to lower ground
/// keeps its distance, and one level at a slope as high as the camera keeps
/// the camera's height above the ground under it. A depth below the ground is
/// left as it is.
fn capped(
    camera: &Transform,
    hit: Option<SurfaceHit>,
    ground: FloatType,
) -> (Option<SurfaceHit>, bool) {
    let Some(hit) = hit else {
        return (None, false);
    };
    if hit.under_ground {
        return (Some(hit), false);
    }
    let origin = camera.transform_point(Vec3::ZERO);
    let camera_height = CRS::Geocentric.to_lle(WGS84_64, origin, 0.).height.val();
    let above = camera_height - ground.min(hit.height);
    let cap = above.max(MIN_CAP_CLEARANCE) / MIN_DEPRESSION.sin();
    if hit.distance.is_nan() || hit.distance <= cap {
        return (Some(hit), false);
    }
    let Some(direction) = camera.forward().try_normalize() else {
        return (Some(hit), false);
    };
    let point = CRS::Geocentric.to_lle(WGS84_64, origin + direction * cap, 0.);
    let hit = SurfaceHit {
        distance: cap,
        latitude: point.lat.val(),
        ..hit
    };
    (Some(hit), true)
}

/// Where the view ray of `camera` meets the height of `start`, the surface a
/// gesture motion started on, raised by `raised` (see
/// [`measure_view_surface`]).
fn held_hit(camera: &Transform, start: &SurfaceHit, raised: FloatType) -> Option<SurfaceHit> {
    let ray = Ray {
        origin: camera.transform_point(Vec3::ZERO),
        direction: camera.forward().try_normalize()?,
    };
    let height = start.height + raised;
    let shell = WGS84_64.offset(height);
    let met = ray_ellipsoid(&ray, shell);
    let hit = |distance: FloatType| {
        (distance.is_finite() && distance > 0.).then(|| SurfaceHit {
            distance,
            latitude: CRS::Geocentric
                .to_lle(WGS84_64, ray.get_point(distance), 0.)
                .lat
                .val(),
            height,
            under_ground: false,
        })
    };
    if met.start > 0. {
        // From above the height: where the ray meets it, if it does.
        return hit(met.start);
    }
    if start.under_ground {
        let camera_lle = CRS::Geocentric.to_lle(WGS84_64, ray.origin, 0.);
        let depth = height - camera_lle.height.val();
        return (depth > 0.).then(|| SurfaceHit {
            distance: depth,
            latitude: camera_lle.lat.val(),
            height,
            under_ground: true,
        });
    }
    // From below it, a ray that rises leaves it where it reaches the
    // height; any other leaves it only past the far side of the globe.
    let radii = Vec3::from_array(shell.one_over_radii);
    let rises = (radii * ray.origin).dot(radii * ray.direction) > 0.;
    if rises { hit(met.end) } else { None }
}

/// Where the view ray of `camera` first meets the drawn ground (see
/// [`measure_view_surface`]); with `kept`, the distance to a crossing found
/// before on the same line, it looks only up to that crossing. `below` is the
/// height of the drawn ground under the camera ([`ground_under`]).
fn view_surface_hit(
    camera: &Transform,
    kept: Option<FloatType>,
    below: FloatType,
    ground: &mut DrawnGround,
) -> Option<SurfaceHit> {
    let ray = Ray {
        origin: camera.transform_point(Vec3::ZERO),
        direction: camera.forward().try_normalize()?,
    };
    let camera_lle = CRS::Geocentric.to_lle(WGS84_64, ray.origin, 0.);
    let height = camera_lle.height.val();
    if below > height {
        return Some(SurfaceHit {
            distance: below - height,
            latitude: camera_lle.lat.val(),
            height: below,
            under_ground: true,
        });
    }
    // How far below the camera the ground under it lies, at least.
    let clearance = height - below;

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
    let end = kept.unwrap_or(end);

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
            if kept.is_some() {
                // The crossing kept is no longer under the ground.
                return view_surface_hit(camera, None, below, ground);
            }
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
        height: crossing.height.val(),
        under_ground: false,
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
        height: sea_level,
        under_ground: false,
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
    /// The tiles read while their height cache was empty.
    decoding: Vec<TileHandle>,
    /// A read filled a tile's height cache.
    decoded: bool,
    /// A tile whose heights were not decoded stood as its lowest ground.
    passed_over: bool,
}

impl<'a, 'w, 's, 'q> DrawnGround<'a, 'w, 's, 'q> {
    fn new(
        qt: &'a mut TerrainTileQuadtree,
        buf: &'a mut BufferStore,
        requesters: &'a TileTerrainDataRequesterQuery<'w, 's, 'q>,
        exaggeration: TerrainExaggeration,
    ) -> Self {
        Self {
            qt,
            buf,
            requesters,
            exaggeration,
            points: Vec::new(),
            tiles: Vec::new(),
            decoding: Vec::new(),
            decoded: false,
            passed_over: false,
        }
    }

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
        let cold = !self.has_height_cache(handle);
        let height = compute_terrain_height_by_tile_handle(
            self.qt,
            self.buf,
            self.requesters,
            &self.exaggeration,
            handle,
            point,
        );
        if cold {
            if !self.decoding.contains(&handle) {
                self.decoding.push(handle);
            }
            self.decoded |= self.has_height_cache(handle);
        }
        height
    }

    fn has_height_cache(&self, handle: TileHandle) -> bool {
        self.qt
            .qt
            .get(handle)
            .and_then(|tile| tile.terrain_data.as_ref())
            .is_some_and(|data| data.has_height_cache())
    }

    /// Whether the drawn ground lies above `position`. Reads the heights of
    /// the tile there only where `position` lies within its height range; once
    /// [`MAX_DECODES`] tiles were decoded, a tile whose cache is empty stands
    /// as its lowest ground, which lies below `position` there.
    fn is_above(&mut self, position: Vec3) -> bool {
        let lle = CRS::Geocentric.to_lle(WGS84_64, position, 0.);
        let point = LngLat::new(lle.lat.val(), lle.lng.val());
        let height = lle.height.val();
        match self.tile_at(&point) {
            None => self.sea_level() > height,
            Some((_, _, highest)) if height >= highest => false,
            Some((_, lowest, _)) if height < lowest => true,
            Some((handle, ..))
                if self.decoding.len() >= MAX_DECODES
                    && !self.decoding.contains(&handle)
                    && !self.has_height_cache(handle) =>
            {
                self.passed_over = true;
                false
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

// test-floor: the removed while_unsettled_the_zoom_distance_follows_only_zooms
// and under_the_ground_a_zoom_keeps_the_zoom_distance tested
// `ViewSurface::zoom_distance`, which is removed; zooming during a motion is
// still checked by the during_a_motion_a_zoom_* tests.
#[cfg(test)]
mod tests {
    use super::*;
    use bevy_app::{App, Update};
    use martini::Martini;
    use navara_camera::{CameraController, calc_camera_target_and_distance};
    use navara_core::{
        Ellipsoid, TileRegion, TileXYZ, WGS84_A_64, WGS84_B_64, vec3_to_xyz, xyz_to_vec3,
    };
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
    /// longitude in degrees, between `range` (none where it is NaN),
    /// counting the height reads. With `cache`, the first read fills its
    /// height cache, as raster-DEM and quantized-mesh data do; without it,
    /// the cache stays empty, as when the DEM can no longer be decoded.
    #[derive(Debug, Clone)]
    struct ShapedTerrain {
        height: fn(FloatType) -> FloatType,
        range: (FloatType, FloatType),
        reads: Arc<AtomicUsize>,
        cache: bool,
        cached: bool,
    }

    impl ShapedTerrain {
        fn new(height: fn(FloatType) -> FloatType, range: (FloatType, FloatType)) -> Self {
            Self {
                height,
                range,
                reads: Arc::default(),
                cache: false,
                cached: false,
            }
        }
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
            self.cached = self.cache;
            Some((self.height)(point.lng.val().to_degrees()))
        }
        fn has_height_cache(&self) -> bool {
            self.cached
        }
        fn current_max_height(&self) -> Option<FloatType> {
            (!self.range.1.is_nan()).then_some(self.range.1)
        }
        fn set_current_max_height(&mut self, _: FloatType) {}
        fn current_min_height(&self) -> Option<FloatType> {
            (!self.range.0.is_nan()).then_some(self.range.0)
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
    fn surface_app(transform: Transform, terrain: Option<Ground>) -> (App, Arc<AtomicUsize>) {
        let (mut app, reads) = terrain_app(terrain);
        app.world_mut().spawn((CameraMarker, transform));
        app.add_systems(Update, measure_view_surface);
        (app, reads)
    }

    /// The app of [`surface_app`] without a camera or systems: the root tile
    /// drawn with a mesh of `terrain`. Returns its height reads.
    fn terrain_app(terrain: Option<Ground>) -> (App, Arc<AtomicUsize>) {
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
                reads: reads.clone(),
                ..ShapedTerrain::new(height, range)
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
        app.init_resource::<ViewSurface>();
        (app, reads)
    }

    /// Whether the last measurement of the drawn surface decoded every
    /// height it needed (see [`ViewSurface::settled`], which a hold makes
    /// false too).
    fn complete(app: &App) -> bool {
        !app.world().resource::<ViewSurface>().incomplete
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
    /// ray, up to the cap of the camera's height over the sine of
    /// [`MIN_DEPRESSION`] (the views 10 degrees down and nearer the horizon),
    /// and a view ray past the horizon meets nothing. The globe without a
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
                let latitude = |point| CRS::Geocentric.to_lle(WGS84_64, point, 0.).lat.val();
                let cap = cap_above(&transform, 0.);
                let expected = calc_camera_target_and_distance(&transform, WGS84_64).map(
                    |(point, distance)| {
                        if distance > cap {
                            let point = transform.translation + transform.forward() * cap;
                            (cap, latitude(point))
                        } else {
                            (distance, latitude(point))
                        }
                    },
                );
                let pose = format!(
                    "{lng}, {lat}, {height} m, heading {heading}, pitch {pitch}, flat tiles {flat_tiles}"
                );
                match (surface(&mut app), expected) {
                    (None, None) => {}
                    (Some((distance, latitude)), Some((expected, expected_latitude))) => {
                        assert!((distance - expected).abs() <= 1e-9 * expected, "{pose}");
                        assert!((latitude - expected_latitude).abs() <= 1e-12, "{pose}");
                    }
                    (actual, expected) => panic!("{pose}: {actual:?}, expected {expected:?}"),
                }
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

    /// A view nearer the horizon than [`MIN_DEPRESSION`] measures no farther
    /// than the camera's height above the ground under it over the sine of
    /// that angle: 20 m over a floor 1,580 m below the ellipsoid, looking 5
    /// degrees down, the floor lies 18.4 km away and the distance is 6.2 km.
    /// Within 1%: the cap takes the height of the crossing the march found,
    /// which its few halvings leave a little below the floor.
    #[test]
    fn a_view_near_the_horizon_measures_no_farther_than_the_cap() {
        let (mut app, _) =
            surface_app(camera(138.6, 20., 200., -5.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600. / MIN_DEPRESSION.sin(), 1e-2);
    }

    /// The cap takes the camera's height above the surface met where that is
    /// greater than above the ground under it: 50 m above the land at a
    /// cliff, looking 10 degrees down at the floor 1,650 m below the camera,
    /// the distance is capped at 1,650 m over the sine of [`MIN_DEPRESSION`],
    /// not at 50 m over it.
    #[test]
    fn looking_down_from_a_height_the_cap_takes_the_height_above_the_surface_met() {
        let lng = CLIFF_EDGE + 20. / (111_320. * LAT.to_radians().cos());
        let (mut app, _) =
            surface_app(camera(lng, 150., 270., -10.), Some((cliff, (-1500., 100.))));
        assert_near(distance(&mut app), 1650. / MIN_DEPRESSION.sin(), 1e-2);
    }

    /// During a motion the cap holds too: a tilt toward the horizon from 20 m
    /// over the floor measures to the height held no farther than the cap
    /// (within 1%, as [`a_view_near_the_horizon_measures_no_farther_than_the_cap`]).
    #[test]
    fn during_a_motion_a_tilt_toward_the_horizon_is_capped() {
        let (mut app, _) = surface_app(
            camera(138.6, 20., 200., -25.),
            Some((floor, (FLOOR, FLOOR))),
        );
        assert_near(distance(&mut app), 1600. / 25_f64.to_radians().sin(), 1e-2);
        set_moving(&mut app, true);
        move_camera(&mut app, camera(138.6, 20., 200., -5.));
        assert_near(distance(&mut app), 1600. / MIN_DEPRESSION.sin(), 1e-2);
    }

    /// A motion that starts from a view cut short at the cap holds the height
    /// of the surface met, not that of the point at the cap: from 20 m over
    /// the floor at -5 degrees, a tilt to -45 degrees measures to the floor,
    /// 1,600 m below the camera (within 1%, as
    /// [`a_view_near_the_horizon_measures_no_farther_than_the_cap`]).
    #[test]
    fn a_motion_started_from_a_capped_view_holds_the_surface_met() {
        let (mut app, _) =
            surface_app(camera(138.6, 20., 200., -5.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600. / MIN_DEPRESSION.sin(), 1e-2);
        set_moving(&mut app, true);
        move_camera(&mut app, camera(138.6, 20., 200., -45.));
        assert_near(distance(&mut app), 1600. / 45_f64.to_radians().sin(), 1e-2);
    }

    /// During a motion a zoom moves a distance cut short at the cap as the
    /// cap moves: 300 m along a view ray 5 degrees down lowers the camera by
    /// 300 m times the sine of 5 degrees, and the cap by that over the sine
    /// of [`MIN_DEPRESSION`], as a fresh measurement finds it (within 1%, as
    /// [`a_view_near_the_horizon_measures_no_farther_than_the_cap`]).
    #[test]
    fn during_a_motion_a_zoom_moves_a_capped_distance_as_the_cap() {
        let start = camera(138.6, 20., 200., -5.);
        let (mut app, _) = surface_app(start, Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600. / MIN_DEPRESSION.sin(), 1e-2);
        set_moving(&mut app, true);
        move_camera(&mut app, zoomed(start, 300.));
        let fresh = fresh_measurement(&mut app).expect("a surface").distance;
        assert_near(distance(&mut app), fresh, 1e-2);
    }

    /// During a motion a zoom moves a distance cut short at the cap no
    /// farther than the surface met, which moves one meter per meter zoomed:
    /// looking 5 degrees up at the cliff's face 1 km away from 100 m above
    /// the floor, the distance is cut short at 100 m over the sine of
    /// [`MIN_DEPRESSION`]; a 600 m zoom toward the face raises the cap past
    /// it, and the distance is to the face.
    #[test]
    fn during_a_motion_a_zoom_moves_a_capped_distance_no_farther_than_the_surface_met() {
        let start = camera(east_of_edge(-1000.), -1400., 90., 5.);
        let (mut app, _) = surface_app(start, Some((cliff, (-1500., 100.))));
        assert_near(distance(&mut app), 100. / MIN_DEPRESSION.sin(), 1e-2);
        let met = fresh_crossing(&mut app).expect("the face").distance;
        set_moving(&mut app, true);
        move_camera(&mut app, zoomed(start, 600.));
        assert_near(distance(&mut app), met - 600., 1e-2);
    }

    /// The cap on the distance for `camera` above ground at `ground` (meters
    /// above the ellipsoid), as [`capped`] takes it.
    fn cap_above(camera: &Transform, ground: FloatType) -> FloatType {
        (height_of(camera) - ground).max(MIN_CAP_CLEARANCE) / MIN_DEPRESSION.sin()
    }

    /// A camera that zooms along its view ray, and moves less than
    /// [`SAME_LINE_OFFSET`] off it, can leave the crossing kept over other
    /// ground: then the whole view ray is measured, as a fresh measurement
    /// does. Looking straight down from 0.5 m east of the cliff's edge, the
    /// crossing is on the land; 0.9 m west and 100 m lower, it hangs over the
    /// floor.
    #[test]
    fn a_kept_crossing_no_longer_under_the_ground_measures_the_whole_ray() {
        let metre = 1. / (111_320. * LAT.to_radians().cos());
        let (mut app, _) = surface_app(
            camera(CLIFF_EDGE + 0.5 * metre, 600., 0., -90.),
            Some((cliff, (-1500., 100.))),
        );
        assert_near(distance(&mut app), 500., 1e-2);
        move_camera(&mut app, camera(CLIFF_EDGE - 0.4 * metre, 500., 0., -90.));
        assert_near(distance(&mut app), 2000., 1e-2);
        assert_eq!(surface(&mut app).map(|(d, _)| d), fresh_distance(&mut app));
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

    /// `camera` moved `along` meters ahead along its view ray, as a zoom
    /// moves it.
    fn zoomed(camera: Transform, along: FloatType) -> Transform {
        Transform {
            translation: camera.translation + camera.forward() * along,
            ..camera
        }
    }

    /// Zooms from where [`known_limit_ground_narrower_than_a_step_is_stepped_over`]
    /// steps over the ridge, in 37 m steps along the view ray, in and back
    /// out, and returns how far along the line from that camera each
    /// measurement put the crossing.
    fn zoom_over_ridge(app: &mut App, start: Transform) -> Vec<FloatType> {
        (0..160)
            .chain((0..160).rev())
            .map(|step| {
                let along = FloatType::from(step) * 37.;
                move_camera(app, zoomed(start, along));
                along + distance(app).expect("a surface")
            })
            .collect()
    }

    /// A zoom moves the camera along its view ray, and every sample of the
    /// march with it: the crossing a zoom measures on that line never lies
    /// past the one measured before, so once a sample meets the ridge the
    /// zoom keeps it, in and back out, instead of stepping over it in the
    /// next frame. Nearer ground is still met: the zoom starts measuring the
    /// floor behind the ridge, and comes to the ridge.
    #[test]
    fn a_zoom_along_the_view_ray_never_measures_past_the_ground_it_met() {
        let start = camera(138.6, 8000., 270., -30.);
        let (mut app, _) = surface_app(start, Some((ridge, (-4000., 2000.))));
        let crossings = zoom_over_ridge(&mut app, start);
        for pair in crossings.windows(2) {
            assert!(
                pair[1] <= pair[0] + 1.,
                "the crossing moved from {} m to {} m along the line",
                pair[0],
                pair[1]
            );
        }
        assert!(crossings[0] > 20_000., "the floor first: {}", crossings[0]);
        assert!(
            crossings[crossings.len() - 1] < 13_000.,
            "the zoom never met the ridge: {:?}",
            crossings.last()
        );
    }

    /// A camera that leaves the line of the last measurement, or a gesture
    /// motion, measures as a fresh measurement would, kept crossing or not.
    #[test]
    fn off_the_view_ray_or_in_a_motion_the_crossing_is_not_kept() {
        let start = camera(138.6, 8000., 270., -30.);
        let (mut app, _) = surface_app(start, Some((ridge, (-4000., 2000.))));
        zoom_over_ridge(&mut app, start);
        let up = start.translation.normalize();
        let side = start.forward().cross(up).normalize();
        for moved in [
            Transform {
                translation: start.translation + side * 5.,
                ..start
            },
            camera(138.6, 8000., 270.01, -30.),
        ] {
            move_camera(&mut app, moved);
            assert_eq!(distance(&mut app), fresh_distance(&mut app));
            zoom_over_ridge(&mut app, start);
        }
        set_moving(&mut app, true);
        move_camera(&mut app, zoomed(start, 100.));
        app.update();
        set_moving(&mut app, false);
        assert_eq!(distance(&mut app), fresh_distance(&mut app));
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

    /// Lands the tile at `coords` (creating it and its ancestors where they
    /// do not exist yet, as the traversal does), drawn with a mesh of the
    /// ground `height` in `range`. Returns its handle and height reads.
    fn add_tile(
        app: &mut App,
        coords: (usize, usize, usize),
        height: fn(FloatType) -> FloatType,
        range: (FloatType, FloatType),
    ) -> (TileHandle, Arc<AtomicUsize>) {
        add_tile_with(app, coords, ShapedTerrain::new(height, range))
    }

    /// [`add_tile`] with the given terrain data.
    fn add_tile_with(
        app: &mut App,
        coords: (usize, usize, usize),
        terrain: ShapedTerrain,
    ) -> (TileHandle, Arc<AtomicUsize>) {
        let mut qt = app.world_mut().resource_mut::<TerrainTileQuadtree>();
        let handle = match qt.qt.leaf(coords) {
            Some(leaf) => leaf.handle(),
            None => qt
                .qt
                .initialize_leaf(coords, &|(x, y, z)| {
                    TerrainTile::new(TileXYZ { x, y, z }, 0., 0.)
                })
                .unwrap(),
        };
        link_to_parents(&mut qt, coords);
        let tile = qt.qt.get_mut(handle).unwrap();
        let reads = terrain.reads.clone();
        tile.terrain_data = Some(Box::new(terrain));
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

    fn ground_1000(_: FloatType) -> FloatType {
        1000.
    }

    /// The tile app with a camera at `transform` over level-14 tiles from
    /// lng 138.6 to 139.4 around [`LAT`], each `terrain`. Returns each
    /// tile's height reads.
    fn tiled_app(transform: Transform, terrain: ShapedTerrain) -> (App, Vec<Arc<AtomicUsize>>) {
        const Z: usize = 14;
        let (mut app, _) = surface_app(transform, None);
        let (x0, y) = tile_coords(138.6, LAT, Z);
        let (x1, _) = tile_coords(139.4, LAT, Z);
        let mut reads = Vec::new();
        for x in x0..=x1 {
            for y in y - 1..=y + 1 {
                let terrain = ShapedTerrain {
                    reads: Arc::default(),
                    ..terrain.clone()
                };
                reads.push(add_tile_with(&mut app, (x, y, Z), terrain).1);
            }
        }
        (app, reads)
    }

    fn tiles_read(reads: &[Arc<AtomicUsize>]) -> usize {
        reads
            .iter()
            .filter(|count| count.load(Ordering::Relaxed) > 0)
            .count()
    }

    /// Where the view ray meets the ellipsoid moved to `height`: the drawn
    /// distance over level ground at that height.
    fn level_ground_distance(transform: &Transform, height: FloatType) -> FloatType {
        let ray = Ray {
            origin: transform.translation,
            direction: transform.forward(),
        };
        ray_ellipsoid(&ray, WGS84_64.offset(height)).start
    }

    /// Where a low view ray runs within the height range of many tiles, a
    /// frame decodes the heights of [`MAX_DECODES`] tiles at most, and a still
    /// view measures again each frame until it reaches the drawn distance
    /// (within 1%), then reads nothing more. No frame on the way measures a
    /// distance shorter than the drawn one, or than the cap
    /// ([`MIN_DEPRESSION`]) where that is shorter, as in the first two cases;
    /// the crossing a fresh march finds is the drawn one. The cases, with the frames they
    /// take: 3,000 m at -5 degrees over ground at 1,000 m in tiles ranging to
    /// 3,200 m (3); 3,000 m at -3 degrees over ground at 0 in tiles ranging to
    /// 5,000 m (4); 8,000 m at -20 degrees over ground at 0 in tiles without a
    /// height range (2).
    #[test]
    fn a_still_view_decodes_a_few_tiles_a_frame_and_reaches_the_drawn_distance() {
        for (height, pitch, ground, range, ground_height, max_frames) in [
            (
                3000.,
                -5.,
                ground_1000 as fn(FloatType) -> FloatType,
                (1000., 3200.),
                1000.,
                3,
            ),
            (3000., -3., flat_ground, (0., 5000.), 0., 4),
            (
                8000.,
                -20.,
                flat_ground,
                (FloatType::NAN, FloatType::NAN),
                0.,
                2,
            ),
        ] {
            let transform = camera(138.6, height, 90., pitch);
            let terrain = ShapedTerrain {
                cache: true,
                ..ShapedTerrain::new(ground, range)
            };
            let (mut app, reads) = tiled_app(transform, terrain);
            let drawn = level_ground_distance(&transform, ground_height);
            let expected = drawn.min(cap_above(&transform, ground_height));
            let mut frames = 0;
            loop {
                let before = tiles_read(&reads);
                app.update();
                frames += 1;
                let measured = surface(&mut app).map(|(distance, _)| distance);
                assert!(
                    measured.is_none_or(|distance| distance >= 0.99 * expected),
                    "pitch {pitch}: frame {frames} measured {measured:?} of {expected}"
                );
                assert!(
                    tiles_read(&reads) - before <= MAX_DECODES,
                    "pitch {pitch}: frame {frames} decoded {} tiles",
                    tiles_read(&reads) - before
                );
                if app.world().resource::<ViewSurface>().settled() {
                    break;
                }
                assert!(frames < 50, "pitch {pitch}: no end");
            }
            let measured = surface(&mut app).map(|(distance, _)| distance);
            assert_near(measured, expected, 1e-2);
            assert!(frames <= max_frames, "pitch {pitch}: {frames} frames");
            assert_near(
                fresh_crossing(&mut app).map(|hit| hit.distance),
                drawn,
                1e-2,
            );
            let total: usize = reads
                .iter()
                .map(|count| count.load(Ordering::Relaxed))
                .sum();
            app.update();
            app.update();
            let after: usize = reads
                .iter()
                .map(|count| count.load(Ordering::Relaxed))
                .sum();
            assert_eq!(
                after, total,
                "pitch {pitch}: a converged still view reads again"
            );
        }
    }

    /// Tiles whose heights never decode do not keep a still view measuring:
    /// once a measurement decoded nothing, the next frame reads nothing.
    #[test]
    fn tiles_that_never_decode_do_not_keep_a_still_view_measuring() {
        let transform = camera(138.6, 3000., 90., -3.);
        let (mut app, reads) = tiled_app(transform, ShapedTerrain::new(flat_ground, (0., 5000.)));
        app.update();
        assert!((1..=MAX_DECODES).contains(&tiles_read(&reads)));
        assert!(app.world().resource::<ViewSurface>().settled());
        let total: usize = reads
            .iter()
            .map(|count| count.load(Ordering::Relaxed))
            .sum();
        for _ in 0..5 {
            app.update();
        }
        let after: usize = reads
            .iter()
            .map(|count| count.load(Ordering::Relaxed))
            .sum();
        assert_eq!(after, total);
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
        qt.qt.get_mut(root).unwrap().terrain_data =
            Some(Box::new(ShapedTerrain::new(height, (level, level))));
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

    /// Sets the camera's [`CameraController::gesture_moving`], giving the
    /// camera a controller first when it has none.
    fn set_moving(app: &mut App, moving: bool) {
        let world = app.world_mut();
        let camera = world
            .query_filtered::<Entity, With<CameraMarker>>()
            .single(world)
            .unwrap();
        if let Some(mut controller) = world.get_mut::<CameraController>(camera) {
            controller.gesture_moving = moving;
            return;
        }
        let mut controller = CameraController::default();
        controller.gesture_moving = moving;
        world.entity_mut(camera).insert(controller);
    }

    /// The distance along the view ray of `camera` to `height` as a motion
    /// holds it: from outside the ellipsoid with its radii grown by
    /// `height`, where the ray enters it; from inside, where the ray leaves
    /// it if it rises; `None` otherwise.
    fn to_height(camera: &Transform, height: FloatType) -> Option<FloatType> {
        let radii = Vec3::new(
            WGS84_A_64 + height,
            WGS84_A_64 + height,
            WGS84_B_64 + height,
        );
        let (o, d) = (camera.translation / radii, camera.forward() / radii);
        let (a, b, c) = (d.dot(d), 2. * o.dot(d), o.dot(o) - 1.);
        let discriminant = b * b - 4. * a * c;
        if discriminant < 0. {
            return None;
        }
        let root = discriminant.sqrt();
        let (near, far) = ((-b - root) / (2. * a), (-b + root) / (2. * a));
        if c > 0. {
            (near > 0.).then_some(near)
        } else {
            (b > 0.).then_some(far)
        }
    }

    /// Longitude (degrees) `meters` east of [`CLIFF_EDGE`].
    fn east_of_edge(meters: FloatType) -> FloatType {
        CLIFF_EDGE + meters / (111_320. * LAT.to_radians().cos())
    }

    /// A camera `height` meters up, `east` meters east of [`CLIFF_EDGE`],
    /// looking west at `pitch`.
    fn over_cliff(east: FloatType, height: FloatType, pitch: FloatType) -> Transform {
        camera(east_of_edge(east), height, 270., pitch)
    }

    /// The valley case: a drag carries the view ray from the land on a
    /// cliff over its edge, where it meets a floor 1,600 m lower. During the
    /// motion the distance is to the height of the land the motion started
    /// on, reading no heights; at rest it is measured again, once.
    #[test]
    fn during_a_motion_the_distance_is_to_the_height_it_started_on() {
        let (mut app, reads) =
            surface_app(over_cliff(500., 150., -25.), Some((cliff, (-1500., 100.))));
        assert_near(distance(&mut app), 50. / 25_f64.to_radians().sin(), 2e-2);
        set_moving(&mut app, true);
        let read = reads.load(Ordering::Relaxed);
        for east in [400., 300., 200., 100., 20.] {
            let camera = over_cliff(east, 150., -25.);
            move_camera(&mut app, camera);
            assert_near(distance(&mut app), to_height(&camera, 100.).unwrap(), 2e-2);
        }
        assert_eq!(
            reads.load(Ordering::Relaxed),
            read,
            "a held frame read heights"
        );

        set_moving(&mut app, false);
        assert_near(distance(&mut app), 1650. / 25_f64.to_radians().sin(), 1e-2);
        assert_eq!(surface(&mut app).map(|(d, _)| d), fresh_distance(&mut app));
        let read = reads.load(Ordering::Relaxed);
        app.update();
        app.update();
        assert_eq!(
            reads.load(Ordering::Relaxed),
            read,
            "a still view read again"
        );
    }

    fn fresh_distance(app: &mut App) -> Option<FloatType> {
        fresh_measurement(app).map(|hit| hit.distance)
    }

    /// A motion that starts while the view ray meets no surface holds the
    /// height of the first surface a measurement meets: looking above the
    /// horizon, then down at the land, then over the cliff's edge.
    #[test]
    fn a_motion_started_on_no_surface_holds_the_first_surface_it_meets() {
        let (mut app, _) = surface_app(over_cliff(500., 150., 10.), Some((cliff, (-1500., 100.))));
        assert_eq!(distance(&mut app), None);
        set_moving(&mut app, true);
        assert_eq!(distance(&mut app), None);
        move_camera(&mut app, over_cliff(500., 150., -25.));
        assert_near(distance(&mut app), 50. / 25_f64.to_radians().sin(), 2e-2);
        let camera = over_cliff(20., 150., -25.);
        move_camera(&mut app, camera);
        assert_near(distance(&mut app), to_height(&camera, 100.).unwrap(), 2e-2);
    }

    /// A tile landing over the points the last measurement read, in the
    /// frame a motion starts, leaves that measurement standing for nothing:
    /// the motion keeps the height of the surface measured with the tile,
    /// a trough 3,600 m below the ellipsoid in place of a floor at 1,580 m.
    #[test]
    fn a_tile_landing_as_a_motion_starts_gives_it_the_surface_measured_with_it() {
        let at = |north: FloatType| camera_at(138.6, LAT + north / 111_000., 20., 0., -90.);
        let (mut app, _) = surface_app(at(0.), Some((floor, (FLOOR, FLOOR))));
        assert_near(distance(&mut app), 1600., 1e-2);
        set_root_terrain(&mut app, trough, -3600.);
        let handle = root_handle(&app);
        land(&mut app, handle);
        set_moving(&mut app, true);
        move_camera(&mut app, at(30.));
        assert_near(distance(&mut app), 3620., 1e-2);
        set_root_terrain(&mut app, floor, FLOOR);
        move_camera(&mut app, at(60.));
        assert_near(distance(&mut app), 3620., 1e-2);
    }

    /// A motion that starts while the measurement has not settled (heights
    /// left to decode) follows the drawn surface until it settles, then
    /// holds its height: from 8,000 m, 16 degrees down (within the cap,
    /// [`MIN_DEPRESSION`]), over ground 1,000 m high that the measurement
    /// reaches in a few frames, and then over sea level west of it.
    #[test]
    fn a_motion_started_before_the_measurement_settles_holds_the_settled_height() {
        let transform = camera(138.6, 8000., 90., -16.);
        let terrain = ShapedTerrain {
            cache: true,
            ..ShapedTerrain::new(ground_1000, (1000., 9000.))
        };
        let (mut app, _) = tiled_app(transform, terrain);
        app.update();
        assert!(!complete(&app));
        set_moving(&mut app, true);
        for _ in 0..10 {
            if complete(&app) {
                break;
            }
            app.update();
        }
        assert!(complete(&app));
        assert_near(
            surface(&mut app).map(|(d, _)| d),
            level_ground_distance(&transform, 1000.),
            1e-2,
        );
        let west = camera(138.0, 8000., 90., -16.);
        move_camera(&mut app, west);
        assert_near(distance(&mut app), to_height(&west, 1000.).unwrap(), 1e-2);
    }

    /// Ground 100 m high west of [`CLIFF_EDGE`], rising 1 m per 10 m east
    /// of it.
    fn rising(lng: FloatType) -> FloatType {
        let east = (lng - CLIFF_EDGE) * 111_320. * LAT.to_radians().cos();
        100. + 0.1 * east.max(0.)
    }

    /// During a motion a view ray that misses the height held meets nothing,
    /// though the drawn ground rises to meet it: from 50 m above the foot of
    /// a slope, the ray meets the slope 88 m east, about 109 m high, and once
    /// tilted above the horizon of that height (about 0.2 degrees down) it
    /// meets the slope 490 m further but not the height held.
    #[test]
    fn during_a_motion_a_view_ray_past_the_held_height_meets_nothing() {
        let at = |pitch| camera(CLIFF_EDGE, 150., 90., pitch);
        let (mut app, _) = surface_app(at(-25.), Some((rising, (100., 5000.))));
        assert_near(distance(&mut app), 88.3 / 25_f64.to_radians().cos(), 2e-2);
        set_moving(&mut app, true);
        for pitch in [-0.1, 0., 10.] {
            move_camera(&mut app, at(pitch));
            assert_eq!(distance(&mut app), None, "pitch {pitch}");
        }
        move_camera(&mut app, at(-25.));
        assert_near(distance(&mut app), 88.3 / 25_f64.to_radians().cos(), 2e-2);
    }

    /// Below the height held, a view ray that rises meets it where it rises
    /// to it, and one that does not meets nothing: looking up at the cliff's
    /// face from 300 m above the floor (from 100 m, the cap,
    /// [`MIN_DEPRESSION`], would cut the 1 km to the face short), then moved
    /// along the face and tilted down.
    #[test]
    fn below_the_held_height_only_a_rising_view_ray_meets_it() {
        let at = |north: FloatType, pitch| {
            camera_at(
                east_of_edge(-1000.),
                LAT + north / 111_000.,
                -1200.,
                90.,
                pitch,
            )
        };
        let (mut app, _) = surface_app(at(0., 5.), Some((cliff, (-1500., 100.))));
        // The face is met where the ray has risen about 87 m.
        assert_near(distance(&mut app), 1000. / 5_f64.to_radians().cos(), 2e-2);
        set_moving(&mut app, true);
        let camera = at(200., 5.);
        move_camera(&mut app, camera);
        let held = to_height(&camera, -1200. + 1000. * 5_f64.to_radians().tan()).unwrap();
        assert_near(distance(&mut app), held, 2e-2);
        move_camera(&mut app, at(200., -10.));
        assert_eq!(distance(&mut app), None);
    }

    /// A motion that starts with the camera below the drawn ground under it
    /// keeps its depth below the height held, whichever way it looks, as at
    /// rest: from 50 m under the land, moved over the floor beyond the edge.
    #[test]
    fn a_motion_started_under_the_ground_keeps_its_depth() {
        let (mut app, _) = surface_app(over_cliff(500., 50., -25.), Some((cliff, (-1500., 100.))));
        assert_near(distance(&mut app), 50., 1e-6);
        set_moving(&mut app, true);
        for pitch in [-25., 30.] {
            move_camera(&mut app, over_cliff(-500., 50., pitch));
            assert_near(distance(&mut app), 50., 1e-6);
        }
    }

    /// An exaggeration changed during a motion takes the height held again,
    /// from the surface measured with it: straight down from 400 m over the
    /// land, which an exaggeration of 2 raises to 200 m, then over the
    /// floor.
    #[test]
    fn an_exaggeration_changed_during_a_motion_takes_the_height_again() {
        let (mut app, _) = surface_app(over_cliff(500., 400., -90.), Some((cliff, (-1500., 100.))));
        assert_near(distance(&mut app), 300., 1e-2);
        set_moving(&mut app, true);
        assert_near(distance(&mut app), 300., 1e-2);
        *app.world_mut().resource_mut::<TerrainExaggeration>() = TerrainExaggeration::new(2., 0.);
        assert_near(distance(&mut app), 200., 1e-2);
        move_camera(&mut app, over_cliff(-500., 400., -90.));
        assert_near(distance(&mut app), 200., 1e-2);
    }

    /// Sets the camera's [`CameraController::lift`], giving the camera a
    /// controller first when it has none.
    fn set_lift(app: &mut App, lift: FloatType) {
        set_moving(app, false);
        let world = app.world_mut();
        let mut controllers = world.query::<&mut CameraController>();
        controllers.single_mut(world).unwrap().lift = lift;
    }

    /// The collision lift raises the height held with the camera, as
    /// MapLibre raises the center elevation a gesture holds: a camera lifted
    /// 10 m when the motion starts and 40 m more as it passes over the edge
    /// keeps its distance, and so does one the lift lowers again. While the
    /// height is held, the surface is not settled: the frame the motion ends
    /// in measures again and may move no camera.
    #[test]
    fn during_a_motion_the_held_height_rises_with_the_collision_lift() {
        let (mut app, _) = surface_app(over_cliff(500., 160., -25.), Some((cliff, (-1500., 100.))));
        set_lift(&mut app, 10.);
        assert_near(distance(&mut app), 60. / 25_f64.to_radians().sin(), 2e-2);
        assert!(app.world().resource::<ViewSurface>().settled());
        set_moving(&mut app, true);
        move_camera(&mut app, over_cliff(20., 200., -25.));
        set_lift(&mut app, 50.);
        set_moving(&mut app, true);
        assert_near(distance(&mut app), 60. / 25_f64.to_radians().sin(), 2e-2);
        assert!(!app.world().resource::<ViewSurface>().settled());
        move_camera(&mut app, over_cliff(20., 150., -25.));
        set_lift(&mut app, 0.);
        set_moving(&mut app, true);
        assert_near(distance(&mut app), 60. / 25_f64.to_radians().sin(), 2e-2);
        set_moving(&mut app, false);
        app.update();
        assert!(app.world().resource::<ViewSurface>().settled());
    }

    /// The pose the camera's step asks for in the next frame, put in place
    /// between `remove_lift` and the ground sample, as the step does.
    #[derive(Resource, Default)]
    struct Step(Option<Transform>);

    fn step(mut asked: ResMut<Step>, mut cameras: Query<&mut Transform, With<CameraMarker>>) {
        if let Some(pose) = asked.0.take() {
            *cameras.single_mut().unwrap() = pose;
        }
    }

    /// The cliff's tile app with the camera's collision systems around a
    /// step, in the order the app runs them: the lift taken off (or
    /// committed), the step, the ground under the pose sampled, the lift
    /// taken again, then the measurement. The camera, asked for at `asked`,
    /// keeps a clearance of 50 m (its near plane).
    fn lifting_app(asked: Transform) -> App {
        use navara_camera::{
            CameraEvent, CameraFrustum, CameraGround, CameraStatus, Orbit, apply_lift, remove_lift,
        };
        let (mut app, _) = terrain_app(Some((cliff, (-1500., 100.))));
        let mut controller = CameraController::default();
        controller.auto_adjust_near_far = false;
        app.world_mut().spawn((
            CameraMarker,
            asked,
            controller,
            Orbit::default(),
            CameraGround::default(),
            CameraFrustum::new(&asked, 50., 1e6, 50_f64.to_radians(), 1.),
            CameraStatus::default(),
        ));
        app.init_resource::<Step>()
            .add_message::<CameraEvent>()
            .add_systems(
                Update,
                (
                    remove_lift,
                    step,
                    super::super::system::sample_camera_ground,
                    apply_lift,
                    measure_view_surface,
                )
                    .chain(),
            );
        app
    }

    /// Runs a frame of [`lifting_app`] whose step asks for `asked`, if any;
    /// returns the distance measured and the camera shown.
    fn lifting_frame(app: &mut App, asked: Option<Transform>) -> (Option<FloatType>, Transform) {
        app.world_mut().resource_mut::<Step>().0 = asked;
        let distance = distance(app);
        let shown = *app
            .world_mut()
            .query_filtered::<&Transform, With<CameraMarker>>()
            .single(app.world())
            .unwrap();
        (distance, shown)
    }

    /// The sample an input carries (a mouse down, a touch start, a pinch
    /// move), which commits the lift in the next frame.
    fn send_sample(app: &mut App) {
        let world = app.world_mut();
        let mut cameras =
            world.query_filtered::<(&Transform, &mut CameraController), With<CameraMarker>>();
        let (camera, mut controller) = cameras.single_mut(world).unwrap();
        let camera = *camera;
        controller.set_terrain_sample(None, &camera);
    }

    /// With the real collision systems: a camera asked for 60 m up over land
    /// 100 m high is shown lifted to 150 m. A mouse down's sample commits
    /// that lift while the camera is at rest, moving no camera, and the drag
    /// that follows (20 m along the land, then over the floor beyond the
    /// edge) holds the height of the land, 100 m: a commit never changes
    /// the height held.
    #[test]
    fn a_lift_committed_before_a_motion_keeps_the_held_height() {
        let held = 50. / 25_f64.to_radians().sin();
        let mut app = lifting_app(over_cliff(500., 60., -25.));
        let (measured, shown) = lifting_frame(&mut app, None);
        assert!(
            (height_of(&shown) - 150.).abs() < 1e-6,
            "{}",
            height_of(&shown)
        );
        assert_near(measured, held, 2e-2);
        send_sample(&mut app);
        let (measured, committed) = lifting_frame(&mut app, None);
        assert_eq!(committed, shown, "the commit moved the camera");
        assert_near(measured, held, 2e-2);
        set_moving(&mut app, true);
        for east in [480., -500.] {
            let (measured, _) = lifting_frame(&mut app, Some(over_cliff(east, 150., -25.)));
            assert_near(measured, held, 2e-2);
        }
    }

    /// With the real collision systems, during a drag that starts lifted 90
    /// m over the land: the lift that comes off over the floor beyond the
    /// edge lowers the camera, and the height held with it; the lift taken
    /// again back on the land raises both; a pinch's sample that commits
    /// the lift mid-motion moves no camera and leaves the height held as it
    /// was. The distance stays the one the drag started with throughout.
    #[test]
    fn during_a_motion_the_held_height_follows_only_the_lift_that_moves_the_camera() {
        let held = 50. / 25_f64.to_radians().sin();
        let mut app = lifting_app(over_cliff(500., 60., -25.));
        assert_near(lifting_frame(&mut app, None).0, held, 2e-2);
        set_moving(&mut app, true);
        for (east, shown_height) in [(480., 150.), (-500., 60.), (480., 150.)] {
            let (measured, shown) = lifting_frame(&mut app, Some(over_cliff(east, 60., -25.)));
            assert!(
                (height_of(&shown) - shown_height).abs() < 1e-6,
                "{east} m east: shown at {} m",
                height_of(&shown)
            );
            assert_near(measured, held, 2e-2);
        }
        send_sample(&mut app);
        let (measured, shown) = lifting_frame(&mut app, None);
        assert!((height_of(&shown) - 150.).abs() < 1e-6);
        assert_near(measured, held, 2e-2);
    }

    fn height_of(camera: &Transform) -> FloatType {
        CRS::Geocentric
            .to_lle(WGS84_64, camera.translation, 0.)
            .height
            .val()
    }

    /// A fresh march over the world as it stands (the camera, the
    /// exaggeration and the tiles): the camera, where the view ray first
    /// meets the drawn ground, and the drawn ground under the camera.
    fn fresh_march(app: &mut App) -> (Transform, Option<SurfaceHit>, FloatType) {
        let mut state: bevy_ecs::system::SystemState<MeasurementParams> =
            bevy_ecs::system::SystemState::new(app.world_mut());
        let (mut qt, mut buf, requesters, exaggeration, cameras) =
            state.get_mut(app.world_mut()).unwrap();
        let camera = *cameras.single().unwrap();
        let mut ground = DrawnGround::new(&mut qt, &mut buf, &requesters, *exaggeration);
        let below = ground_under(&camera, &mut ground);
        let hit = view_surface_hit(&camera, None, below, &mut ground);
        (camera, hit, below)
    }

    /// A fresh measurement of the world as it stands, cut short at the cap
    /// as a measurement does, and the drawn ground under the camera.
    fn fresh_measured(app: &mut App) -> (Option<SurfaceHit>, FloatType) {
        let (camera, hit, below) = fresh_march(app);
        (capped(&camera, hit, below).0, below)
    }

    /// A fresh measurement of the world as it stands (see [`fresh_measured`]).
    fn fresh_measurement(app: &mut App) -> Option<SurfaceHit> {
        fresh_measured(app).0
    }

    /// Where the view ray first meets the drawn ground, by a fresh march,
    /// the cap aside.
    fn fresh_crossing(app: &mut App) -> Option<SurfaceHit> {
        fresh_march(app).1
    }

    fn deep(_: FloatType) -> FloatType {
        -2500.
    }

    fn high(_: FloatType) -> FloatType {
        300.
    }

    /// The distance along the view ray of `camera` to the height of
    /// `start`, the surface a motion started on over drawn ground at
    /// `ground`, as the motion holds it: [`to_height`] up to the cap
    /// ([`cap_above`]), and from inside the height, for a motion that started
    /// under the ground, the camera's depth below it.
    fn held_distance(
        camera: &Transform,
        start: &SurfaceHit,
        ground: FloatType,
    ) -> Option<FloatType> {
        let radii = Vec3::new(
            WGS84_A_64 + start.height,
            WGS84_A_64 + start.height,
            WGS84_B_64 + start.height,
        );
        let inside = (camera.translation / radii).length_squared() <= 1.;
        if start.under_ground && inside {
            let height = CRS::Geocentric
                .to_lle(WGS84_64, camera.translation, 0.)
                .height
                .val();
            return (start.height > height).then_some(start.height - height);
        }
        to_height(camera, start.height)
            .map(|distance| distance.min(cap_above(camera, ground.min(start.height))))
    }

    /// The surface a gesture motion holds, as the property below models it.
    #[derive(Clone, Copy, Debug)]
    enum ModelHold {
        /// Waits for a settled measurement that meets a surface.
        Waiting,
        /// The surface held, and the drawn ground under the camera it was
        /// measured for.
        Held(SurfaceHit, FloatType),
    }

    /// Keeping the last measurement changes nothing: after any sequence of
    /// camera moves (grazing ones and ones above the horizon included), tiles
    /// landing over the view or elsewhere, tiles losing their mesh,
    /// exaggeration changes, gesture
    /// motions starting or ending and frames where nothing happens, the kept
    /// surface, once settled, equals a fresh measurement outside a motion,
    /// both cut short at the cap ([`MIN_DEPRESSION`]).
    /// During one it is the distance to the height of the surface measured
    /// for the camera before the motion's first move ([`held_distance`]), or,
    /// while that met nothing, of the first surface a settled measurement
    /// meets; an exaggeration change takes the height again from the surface
    /// measured with it. A motion starts with a camera move, as a drag's
    /// first frame moves the camera. Most tiles fill a height cache on their
    /// first read and some never do, so measurements run out of their decode
    /// budget and settle over the following frames. 25 fixed seeds of 120
    /// steps; each kind of step is reached at least 100 times, an unsettled
    /// measurement at least 25 times, a held distance at least 300 times, a
    /// held view ray meeting nothing, a motion started on no surface and a
    /// motion started under the ground at least 5 times each.
    #[test]
    fn the_kept_measurement_equals_a_fresh_one() {
        let grounds: [Ground; 4] = [
            (floor, (FLOOR, 0.)),
            (deep, (-2500., -2500.)),
            (high, (0., 300.)),
            (high, (FLOOR, 3000.)),
        ];
        // Steps of each kind: camera moves, landings, mesh losses,
        // exaggeration changes, frames where nothing happens, motions
        // starting or ending.
        let mut reached = [0usize; 6];
        let mut unsettled = 0;
        // Held distances checked, held rays meeting nothing, motions started
        // on no surface, motions started under the ground.
        let (mut held, mut held_none, mut waited, mut under) = (0, 0, 0, 0);
        for run in 0..25u64 {
            let mut seed: u64 = 0x5eed_1234_abcd_0001 ^ run.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let mut next = move || {
                seed = seed
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                (seed >> 11) as FloatType / (1u64 << 53) as FloatType
            };
            let terrain = |next: &mut dyn FnMut() -> FloatType| {
                let (height, range) = grounds[(next() * 4.) as usize];
                ShapedTerrain {
                    cache: next() < 0.85,
                    ..ShapedTerrain::new(height, range)
                }
            };
            // One in ten looks above the horizon, at no surface.
            let random_camera = |next: &mut dyn FnMut() -> FloatType| {
                let (lng, height, heading) =
                    (138.55 + 0.1 * next(), 20. + 5000. * next(), 360. * next());
                let pitch = if next() < 0.1 {
                    10.
                } else {
                    -2. - 88. * next() * next()
                };
                camera(lng, height, heading, pitch)
            };
            let (mut app, _) =
                surface_app(camera(138.6, 200., 0., -30.), Some((cliff, (-1500., 100.))));
            // Level-14 tiles under the views, ranging from below the deepest
            // to above the highest ground, so that grazing views meet more
            // tiles within range than one measurement decodes.
            let (x0, y1) = tile_coords(138.5, LAT - 0.05, 14);
            let (x1, y0) = tile_coords(138.7, LAT + 0.05, 14);
            for x in x0..=x1 {
                for y in y0..=y1 {
                    let height = [floor, deep, high][(next() * 3.) as usize];
                    let terrain = ShapedTerrain {
                        cache: next() < 0.85,
                        ..ShapedTerrain::new(height, (-2600., 3000.))
                    };
                    add_tile_with(&mut app, (x, y, 14), terrain);
                }
            }
            // The app runs a frame before the steps, as it does every frame
            // from its start.
            for _ in 0..20 {
                app.update();
                if app.world().resource::<ViewSurface>().settled() {
                    break;
                }
            }
            let mut landed: Vec<(TileHandle, Entity)> = Vec::new();
            let mut motion: Option<ModelHold> = None;
            for step in 0..120 {
                let kind = match (next() * 6.) as usize {
                    0 => {
                        move_camera(&mut app, random_camera(&mut next));
                        0
                    }
                    1 => {
                        let lng = 138.55 + 0.1 * next();
                        let lat = LAT - 0.03 + 0.06 * next();
                        let z = 12 + (next() * 4.) as usize;
                        let (x, y) = tile_coords(lng, lat, z);
                        let terrain = terrain(&mut next);
                        let (handle, _) = add_tile_with(&mut app, (x, y, z), terrain);
                        let marker = app
                            .world_mut()
                            .spawn(TileMeshMarker {
                                handle,
                                ready_parent_tile_handle: None,
                            })
                            .id();
                        landed.push((handle, marker));
                        1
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
                        2
                    }
                    3 => {
                        *app.world_mut().resource_mut::<TerrainExaggeration>() =
                            TerrainExaggeration::new(0.5 + 2.5 * next(), -1000. + 2000. * next());
                        // Taken again from the surface measured with it.
                        if let Some(hold) = motion.as_mut() {
                            *hold = ModelHold::Waiting;
                        }
                        3
                    }
                    5 => {
                        if motion.take().is_none() {
                            // The camera has settled, so this measures what
                            // the motion starts on without decoding.
                            let (start, below) = fresh_measured(&mut app);
                            waited += usize::from(start.is_none());
                            under += usize::from(start.is_some_and(|hit| hit.under_ground));
                            let hold =
                                start.map_or(ModelHold::Waiting, |hit| ModelHold::Held(hit, below));
                            motion = Some(hold);
                            move_camera(&mut app, random_camera(&mut next));
                        }
                        set_moving(&mut app, motion.is_some());
                        5
                    }
                    _ => 4,
                };
                reached[kind] += 1;
                app.update();
                let mut frames = 0;
                while !complete(&app) {
                    unsettled += 1;
                    frames += 1;
                    assert!(frames < 20, "run {run}, step {step}: never settles");
                    app.update();
                }
                let kept = app.world().resource::<ViewSurface>().hit;
                // The frame a motion ends in may move no camera, so a held
                // surface is not final.
                assert_eq!(
                    app.world().resource::<ViewSurface>().settled(),
                    motion.is_none(),
                    "run {run}, step {step}: settled"
                );
                let Some(hold) = motion.as_mut() else {
                    assert_eq!(kept, fresh_measurement(&mut app), "run {run}, step {step}");
                    continue;
                };
                if let ModelHold::Waiting = hold {
                    // The first settled measurement that meets a surface.
                    match fresh_measured(&mut app) {
                        (Some(hit), below) => *hold = ModelHold::Held(hit, below),
                        (None, _) => {
                            assert_eq!(kept, None, "run {run}, step {step}: waiting");
                            continue;
                        }
                    }
                }
                let ModelHold::Held(start, below) = *hold else {
                    unreachable!()
                };
                let camera = app
                    .world_mut()
                    .query_filtered::<&Transform, With<CameraMarker>>()
                    .single(app.world())
                    .copied()
                    .unwrap();
                held += 1;
                match (
                    kept.map(|hit| hit.distance),
                    held_distance(&camera, &start, below),
                ) {
                    (None, None) => held_none += 1,
                    (Some(kept), Some(expected)) => assert!(
                        (kept - expected).abs() <= 1e-6 * expected,
                        "run {run}, step {step}: held {kept}, expected {expected}"
                    ),
                    (kept, expected) => {
                        panic!("run {run}, step {step}: held {kept:?}, expected {expected:?}")
                    }
                }
            }
        }
        assert!(reached.iter().all(|&n| n >= 100), "{reached:?}");
        assert!(unsettled >= 25, "{unsettled} unsettled measurements");
        eprintln!(
            "steps {reached:?}, unsettled {unsettled}, held {held}, held meeting nothing {held_none}, started on no surface {waited}, started under the ground {under}"
        );
        assert!(
            held >= 300 && held_none >= 5 && waited >= 5 && under >= 5,
            "held {held}, held meeting nothing {held_none}, started on no surface {waited}, started under the ground {under}"
        );
    }
}
