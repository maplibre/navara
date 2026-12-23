use bevy_ecs::entity::Entity;
use martini::Martini;
use navara_buffer_store::{BufferStore, Handle};
use navara_core::{
    Aabb, Angle, ElevationDecoder, Ellipsoid, Extent, LLE, Meters, Radians, TileRegion, XYZ,
};
use navara_geometry::{
    Geometry, ReturnedConstructedTerrainMesh, UpsamplableTerrainGeometry, UpsampledTerrainGeometry,
    decode_height_from_dem, mercator_y, mercator_y_to_lat, sample_dem_grid_height,
    tile_triangles_with_heights,
};
use navara_math::FloatType;

use crate::terrain_data_requester::TileTerrainDataRequesterQuery;

use super::{TerrainConstructContext, TerrainData};

/// Cells per side of the even grid that stands for a tile without relief.
const PLANE_SEGMENTS: usize = 16;

#[derive(Debug, Default, Clone)]
pub struct RasterDEMData {
    pub decoder: ElevationDecoder,
    pub data_requester_entity_id: Option<Entity>,
    // Indicates the max height of the terrain from the globe surface.
    pub current_max_height: Option<FloatType>,
    pub current_min_height: Option<FloatType>,
    pub heights_handle: Option<Handle>,
}

impl RasterDEMData {
    pub fn new(decoder: ElevationDecoder) -> Self {
        Self {
            decoder,
            ..Default::default()
        }
    }
}

impl TerrainData for RasterDEMData {
    fn has_height_cache(&self) -> bool {
        self.heights_handle.is_some()
    }

    fn data_requester_entity_id(&self) -> Option<Entity> {
        self.data_requester_entity_id
    }

    fn set_data_requester_entity_id(&mut self, e: Option<Entity>) {
        self.data_requester_entity_id = e;
    }

    fn compute_height_at_point(
        &mut self,
        extent: &Extent<FloatType, Radians>,
        buf: &mut BufferStore,
        terrain_data_requesters: &TileTerrainDataRequesterQuery,
        point: &navara_core::LngLat<FloatType, navara_core::Radians>,
    ) -> Option<FloatType> {
        let heights = if let Some(handle) = &self.heights_handle {
            buf.get_f32(handle)?
        } else {
            let (_, data_requester) = terrain_data_requesters
                .get(self.data_requester_entity_id()?)
                .ok()?;
            let bytes = buf.get_u8(&data_requester.handle)?;
            let size = ((bytes.len() / 4) as f64).sqrt() as usize;

            let mut result = vec![];
            for y in (0..size).rev() {
                for x in 0..size {
                    let i = y * size + x;

                    let k = i * 4;
                    let r = bytes[k] as i64;
                    let g = bytes[k + 1] as i64;
                    let b = bytes[k + 2] as i64;

                    result.push(decode_height_from_dem(r, g, b, 0., &self.decoder) as f32)
                }
            }

            self.heights_handle = Some(buf.new_f32(result));
            buf.get_f32(&self.heights_handle.unwrap())?
        };

        sample_dem_grid_height(extent, heights, point)
    }

    fn current_max_height(&self) -> Option<FloatType> {
        self.current_max_height
    }

    fn set_current_max_height(&mut self, h: FloatType) {
        self.current_max_height = Some(h);
    }

    fn current_min_height(&self) -> Option<FloatType> {
        self.current_min_height
    }

    fn set_current_min_height(&mut self, h: FloatType) {
        self.current_min_height = Some(h);
    }

    fn construct_terrain_mesh(
        &self,
        ellipsoid: Ellipsoid<FloatType>,
        ctx: &TerrainConstructContext,
        bytes: &[u8],
        geoid_height: FloatType,
        martini: Option<&mut Martini>,
    ) -> ReturnedConstructedTerrainMesh {
        let martini = martini.expect("RasterDEM requires a Martini instance");
        let width = martini.size as usize - 1;
        let read_height = |x: usize, y: usize| {
            let i = y.min(width - 1) * width + x.min(width - 1);
            let r = bytes[i * 4] as i64;
            let g = bytes[i * 4 + 1] as i64;
            let b = bytes[i * 4 + 2] as i64;
            decode_height_from_dem(r, g, b, geoid_height, &self.decoder)
        };
        self.construct_with(ellipsoid, ctx, martini, &read_height)
    }

    fn upsample(
        &self,
        regions: &[TileRegion],
        upsamplable_geometry: UpsamplableTerrainGeometry,
    ) -> Option<UpsampledTerrainGeometry> {
        UpsampledTerrainGeometry::new_from_path(upsamplable_geometry, regions)
    }

    fn destroy(&mut self, buf: &mut BufferStore) {
        if let Some(handle) = self.heights_handle.take() {
            buf.remove(&handle);
            self.heights_handle = None;
        }
    }

    fn box_clone(&self) -> Box<dyn TerrainData> {
        Box::new(self.clone())
    }

    fn decoder(&self) -> Option<&ElevationDecoder> {
        Some(&self.decoder)
    }
}

impl RasterDEMData {
    /// Mesh a decoded height grid (row 0 = north, `(martini.size - 1)²`
    /// samples) exactly like [`TerrainData::construct_terrain_mesh`] meshes raw
    /// DEM pixels. Used for upsampled tiles, whose grid is resampled from a
    /// real-DEM ancestor, so they simplify at their own level's error tolerance.
    pub fn construct_terrain_mesh_from_grid(
        &self,
        ellipsoid: Ellipsoid<FloatType>,
        ctx: &TerrainConstructContext,
        grid: &[f32],
        martini: &mut Martini,
    ) -> ReturnedConstructedTerrainMesh {
        let width = martini.size as usize - 1;
        let read_height =
            |x: usize, y: usize| grid[y.min(width - 1) * width + x.min(width - 1)] as FloatType;
        self.construct_with(ellipsoid, ctx, martini, &read_height)
    }

    fn construct_with<F: Fn(usize, usize) -> FloatType>(
        &self,
        ellipsoid: Ellipsoid<FloatType>,
        ctx: &TerrainConstructContext,
        martini: &mut Martini,
        read_height: &F,
    ) -> ReturnedConstructedTerrainMesh {
        let extent = &ctx.extent;
        let martini_size = martini.size as usize;

        let mut heights = vec![];
        let mut max_height = f64::NEG_INFINITY;
        let mut min_height = f64::INFINITY;

        // RTC origin only: the pole extension is excluded so the origin stays on
        // the terrain grid it makes precise. Cap vertices are placed from
        // absolute coordinates, and culling uses `TerrainTile::aabb` instead.
        let aabb = Aabb::from_extent_f64(
            *extent,
            0.,
            ctx.max_height, // Use parent max_height
        );
        let tile_center = aabb.center;

        let max_error = max_mesh_error(ctx, &ellipsoid);

        // Raster-dem tiles are WebMercator: the DEM pixel grid — and therefore
        // martini's (u, v) mesh space — is uniform in Mercator northing, not
        // latitude. Recover each vertex's latitude through the Mercator lerp so
        // the (u, v)-fraction UVs line up with WM raster textures draped on the
        // same mesh (a latitude lerp misplace them, worst at low zoom).
        let merc_south = mercator_y(extent.south.val());
        let merc_north = mercator_y(extent.north.val());

        // An edge is straight, so it runs below the globe's surface. The mesh
        // counts that sag as error, or an edge over flat ground could span the
        // whole tile however much of the globe that is.
        let cell = (extent.east - extent.west).val() / (martini_size - 1) as FloatType;
        let sag_per_cell: Vec<FloatType> = (0..martini_size)
            .map(|y| {
                let v = 1. - y as FloatType / (martini_size - 1) as FloatType;
                let lat = mercator_y_to_lat(merc_south + (merc_north - merc_south) * v);
                chord_sag(ellipsoid.semi_major_axis(), cell * lat.cos())
            })
            .collect();
        // Mercator keeps shapes, so a cell is as tall as it is wide.
        let edge_sag = |(ax, ay): (usize, usize), (bx, by): (usize, usize)| {
            let (dx, dy) = (ax as i32 - bx as i32, ay as i32 - by as i32);
            sag_per_cell[(ay + by) / 2] * (dx * dx + dy * dy) as FloatType
        };

        let mut martini_tile = martini.create_curved_terrain(read_height, &edge_sag);

        // The relief needs no vertices of its own, and an even grid keeps the
        // tile closer to the globe than the tolerance asks for. Large tiles
        // need more than the grid. The grid cuts some cells along the diagonal
        // martini does not check, so relief there is within the tolerance only
        // approximately.
        let grid_cell = (martini_size - 1) as FloatType / PLANE_SEGMENTS as FloatType;
        let grid_sag =
            sag_per_cell.iter().copied().fold(0., FloatType::max) * 2. * grid_cell * grid_cell;
        if martini_tile.max_height_error() <= max_error && grid_sag <= max_error {
            // tile_triangles_with_heights already includes RTC translation
            return tile_triangles_with_heights(
                ellipsoid,
                extent,
                PLANE_SEGMENTS,
                read_height,
                martini_size - 1,
                martini_size - 1,
                ctx.max_height,
                true,
            );
        }

        let (vertices, indices, uvs) =
            martini_tile.construct_mesh(martini, max_error, &mut |(u, v)| {
                let dlng = (extent.east - extent.west) * u;

                let lng = extent.west + dlng;
                let lat = Angle::new(mercator_y_to_lat(
                    merc_south + (merc_north - merc_south) * v,
                ));
                let x = (u * martini_size as FloatType) as usize;
                let y = ((1. - v) * martini_size as FloatType) as usize;
                let h = read_height(x, y);

                let XYZ { x, y, z } = ellipsoid.lle_to_xyz(LLE {
                    lng,
                    lat,
                    height: Meters::new(h),
                });

                heights.push(h as f32);
                max_height = max_height.max(h);
                min_height = min_height.min(h);

                (
                    x.val() - tile_center.x,
                    y.val() - tile_center.y,
                    z.val() - tile_center.z,
                )
            });

        ReturnedConstructedTerrainMesh {
            geometry: Geometry {
                vertices,
                indices,
                uvs,
                ..Default::default()
            },
            max_height,
            min_height,
            heights,
            rtc_translation: Some(tile_center),
            watermask: None,
        }
    }
}

/// How far, in meters, the simplified mesh of a tile may be from its DEM.
///
/// This is a trial and error value. We can update it if necessary, but...
/// 1. The raw geometric error is too large, so you need to adjust the value.
/// 2. If the error is still large when you are close to the tile, upsampling might not work well.
fn max_mesh_error(ctx: &TerrainConstructContext, ellipsoid: &Ellipsoid<FloatType>) -> FloatType {
    (ctx.get_level_maximum_geometric_error(ellipsoid, 65.) / 2.).min(1024.)
}

/// How far, in meters, the middle of a chord lies below a sphere of `radius`,
/// for the small `angle` in radians that the chord spans. It grows with the
/// square of the angle.
fn chord_sag(radius: FloatType, angle: FloatType) -> FloatType {
    radius * angle * angle / 8.
}

#[cfg(test)]
mod test {
    use martini::Martini;
    use navara_core::{Angle, LngLat, MAPBOX_ELEVATION_DECODER, Meters, TileXYZ, WGS84_64, XYZ};
    use navara_geometry::{ReturnedConstructedTerrainMesh, calculate_skirt_height};
    use proptest::{prelude::*, test_runner::RngSeed};

    use crate::{TerrainConstructContext, TerrainTile};

    use super::{
        PLANE_SEGMENTS, RasterDEMData, TerrainData, decode_height_from_dem, max_mesh_error,
        sample_dem_grid_height,
    };

    const GRID: usize = 256;

    fn config() -> ProptestConfig {
        let mut config = ProptestConfig::default();
        if std::env::var_os("PROPTEST_CASES").is_none() {
            config.cases = 48;
        }
        if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
            config.rng_seed = RngSeed::Fixed(0x6765_6f69_6421);
        }
        config
    }

    /// The mesh the heights alone give, not counting the curve of the globe.
    fn mesh_by_heights(coords: TileXYZ, grid: &[f32]) -> Vec<u32> {
        let mut martini = Martini::new(GRID as u32 + 1);
        let read = |x: usize, y: usize| grid[y.min(GRID - 1) * GRID + x.min(GRID - 1)] as f64;
        let tolerance = max_mesh_error(&context(coords), &WGS84_64);
        martini
            .create_terrain(&read)
            .construct_mesh(&mut martini, tolerance, &mut |(u, v)| (u, v, 0.))
            .1
    }

    fn context(coords: TileXYZ) -> TerrainConstructContext {
        let tile = TerrainTile::new(coords, 0., 0.);
        TerrainConstructContext {
            coords: tile.coords,
            extent: tile.extent,
            max_height: tile.max_height,
        }
    }

    /// The heights of a tile's DEM pixels: islands of `amplitude` meters in a
    /// flat sea at `base`, `waves` of them around the globe. They are
    /// functions of the position in the world, so neighbouring tiles meet.
    fn world_grid(coords: &TileXYZ, base: f64, amplitude: f64, waves: f64) -> Vec<f32> {
        let turn = std::f64::consts::TAU / (1u64 << coords.z) as f64;
        (0..GRID * GRID)
            .map(|i| {
                let x = (coords.x as f64 + (i % GRID) as f64 / GRID as f64) * turn;
                let y = (coords.y as f64 + (i / GRID) as f64 / GRID as f64) * turn;
                let wave = (x * waves).sin() * (y * waves).cos();
                (base + amplitude * (2. * wave - 1.).max(0.)) as f32
            })
            .collect()
    }

    fn mesh_of(coords: TileXYZ, grid: &[f32]) -> ReturnedConstructedTerrainMesh {
        RasterDEMData::new(MAPBOX_ELEVATION_DECODER).construct_terrain_mesh_from_grid(
            WGS84_64,
            &context(coords),
            grid,
            &mut Martini::new(GRID as u32 + 1),
        )
    }

    /// Vertex positions relative to the center of the globe.
    fn positions(mesh: &ReturnedConstructedTerrainMesh) -> Vec<[f64; 3]> {
        let c = mesh.rtc_translation.unwrap();
        mesh.geometry
            .vertices
            .as_chunks::<3>()
            .0
            .iter()
            .map(|v| [v[0] as f64 + c.x, v[1] as f64 + c.y, v[2] as f64 + c.z])
            .collect()
    }

    fn lerp(a: [f64; 3], b: [f64; 3], t: f64) -> [f64; 3] {
        [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
    }

    fn altitude([x, y, z]: [f64; 3]) -> f64 {
        WGS84_64
            .xyz_to_lle(XYZ {
                x: Meters::new(x),
                y: Meters::new(y),
                z: Meters::new(z),
            })
            .height
            .val()
    }

    fn coords() -> impl Strategy<Value = TileXYZ> {
        (0usize..=12).prop_flat_map(|z| {
            (0..1usize << z, 0..1usize << z).prop_map(move |(x, y)| TileXYZ { x, y, z })
        })
    }

    proptest! {
        #![proptest_config(config())]

        /// The middle of every mesh edge is within the tile's tolerance of the
        /// height its two ends share, and of the DEM where a pixel lies there,
        /// at any zoom level and on flat ground and relief alike: a chord does
        /// not cut through the globe.
        #[test]
        fn mesh_edges_follow_the_curve_of_the_globe(
            coords in coords(),
            base in -6000f64..6000.,
            amplitude in prop_oneof![Just(0.), 0f64..3000.],
            waves in 1f64..2000.,
        ) {
            let tolerance = max_mesh_error(&context(coords), &WGS84_64);
            let grid = world_grid(&coords, base, amplitude, waves);
            let mesh = mesh_of(coords, &grid);
            let positions = positions(&mesh);
            // The DEM column or row of the middle of two UVs, if one is there.
            let pixel = |a: f32, b: f32| {
                let at = (a + b) as f64 / 2. * GRID as f64;
                (at.fract() == 0.).then_some((at as usize).min(GRID - 1))
            };
            let uvs = mesh.geometry.uvs.as_chunks::<2>().0;
            // The even grid stands for a tile whose relief is within the
            // tolerance, so it may be off by the relief on top of the sag.
            let even = mesh.heights.len() == (PLANE_SEGMENTS + 1).pow(2);
            let off_limit = if even { 2. * tolerance } else { tolerance };
            for triangle in mesh.geometry.indices.as_chunks::<3>().0 {
                for (i, j) in [(0, 1), (1, 2), (2, 0)] {
                    let (a, b) = (triangle[i] as usize, triangle[j] as usize);
                    let ends = (mesh.heights[a] + mesh.heights[b]) as f64 / 2.;
                    let middle = altitude(lerp(positions[a], positions[b], 0.5));
                    let sag = ends - middle;
                    // 1 %: the estimate takes the globe for a sphere. 1 m:
                    // vertices are f32.
                    prop_assert!(
                        sag <= tolerance * 1.01 + 1.,
                        "{coords:?}: an edge sags {sag} m, tolerance {tolerance} m"
                    );
                    let (x, y) = (
                        pixel(uvs[a][0], uvs[b][0]),
                        pixel(1. - uvs[a][1], 1. - uvs[b][1]),
                    );
                    if let (Some(x), Some(y)) = (x, y) {
                        let off = (grid[y * GRID + x] as f64 - middle).abs();
                        prop_assert!(
                            off <= off_limit * 1.01 + 1.,
                            "{coords:?}: an edge is {off} m off the DEM, limit {off_limit} m"
                        );
                    }
                }
            }
        }

        /// Where two tiles of one zoom level meet, their edges are apart by
        /// less than the skirt that covers the gap.
        #[test]
        fn neighbouring_tiles_meet_within_the_skirt(
            west in coords().prop_filter("a neighbour to the east", |c| c.z > 0),
            base in -6000f64..6000.,
            amplitude in prop_oneof![Just(0.), 0f64..3000.],
            waves in 1f64..50.,
        ) {
            let east = TileXYZ { x: (west.x + 1) % (1 << west.z), ..west };
            // The vertices of the meridian the tiles share, south to north.
            let border = |coords: TileXYZ, u: f32| {
                let mesh = mesh_of(coords, &world_grid(&coords, base, amplitude, waves));
                let mut border: Vec<_> = positions(&mesh)
                    .into_iter()
                    .zip(mesh.geometry.uvs.as_chunks::<2>().0.iter())
                    .filter(|(_, uv)| uv[0] == u)
                    .map(|(position, uv)| (uv[1] as f64, position))
                    .collect();
                border.sort_by(|a, b| a.0.total_cmp(&b.0));
                border
            };
            let height_at = |border: &[(f64, [f64; 3])], v: f64| {
                let next = border.partition_point(|b| b.0 < v).clamp(1, border.len() - 1);
                let (a, b) = (border[next - 1], border[next]);
                altitude(lerp(a.1, b.1, (v - a.0) / (b.0 - a.0)))
            };
            let (left, right) = (border(west, 1.), border(east, 0.));
            let skirt = calculate_skirt_height(&WGS84_64, west.z, 1.) as f64;
            for i in 0..=GRID {
                let v = i as f64 / GRID as f64;
                let gap = (height_at(&left, v) - height_at(&right, v)).abs();
                prop_assert!(gap < skirt, "{west:?}: {gap} m apart at v {v}, skirt {skirt} m");
            }
        }
    }

    /// A tile gets at least the triangles its heights alone call for, and one
    /// without relief at least the even grid while that grid follows the
    /// globe: counting the curve never makes a mesh coarser.
    #[test]
    fn the_curve_of_the_globe_only_adds_triangles() {
        for z in 0..=16usize {
            let mut kept = 0;
            for amplitude in [0., 20., 200., 1000., 3000.] {
                let coords = TileXYZ {
                    x: (1 << z) * 7 / 8,
                    y: (1 << z) * 3 / 8,
                    z,
                };
                // One island per quarter of a tile.
                let grid = world_grid(&coords, 100., amplitude, 4. * (1u64 << z) as f64);
                let by_heights = mesh_by_heights(coords, &grid);
                let mesh = mesh_of(coords, &grid).geometry.indices;
                let label = format!("z{z}, {amplitude} m");
                if by_heights.len() > 6 {
                    assert!(mesh.len() >= by_heights.len(), "{label}");
                    kept += (mesh == by_heights) as usize;
                } else {
                    assert!(
                        mesh.len() >= PLANE_SEGMENTS * PLANE_SEGMENTS * 6,
                        "{label}: {}",
                        mesh.len()
                    );
                }
            }
            // The curve is far below the tolerance of a high-zoom tile.
            assert!(z < 12 || kept > 0, "z{z}: no mesh with relief is unchanged");
        }
    }

    /// Meshing a decoded height grid must produce the same mesh as meshing
    /// the DEM pixels it was decoded from: that is what makes an upsampled
    /// tile (built from a resampled grid) look like a real tile.
    #[test]
    fn grid_and_pixel_meshes_agree() {
        let decoder = MAPBOX_ELEVATION_DECODER;
        let width = 16usize;
        let mut bytes = Vec::with_capacity(width * width * 4);
        for y in 0..width {
            for x in 0..width {
                let height = 120.0 + (x as f64 * 0.7).sin() * 80.0 + (y as f64 * 0.4).cos() * 50.0;
                let h = ((height - decoder.offset) / decoder.epsilon) as i64;
                bytes.extend_from_slice(&[
                    ((h >> 16) & 255) as u8,
                    ((h >> 8) & 255) as u8,
                    (h & 255) as u8,
                    255,
                ]);
            }
        }
        let grid: Vec<f32> = (0..width * width)
            .map(|i| {
                decode_height_from_dem(
                    bytes[i * 4] as i64,
                    bytes[i * 4 + 1] as i64,
                    bytes[i * 4 + 2] as i64,
                    0.,
                    &decoder,
                ) as f32
            })
            .collect();

        let tile = TerrainTile::new(TileXYZ { x: 3, y: 1, z: 2 }, 300., 0.);
        let ctx = TerrainConstructContext {
            coords: tile.coords,
            extent: tile.extent,
            max_height: tile.max_height,
        };
        let data = RasterDEMData::new(decoder);

        let mut martini = Martini::new(width as u32 + 1);
        let from_pixels =
            data.construct_terrain_mesh(WGS84_64, &ctx, &bytes, 0., Some(&mut martini));
        let mut martini = Martini::new(width as u32 + 1);
        let from_grid = data.construct_terrain_mesh_from_grid(WGS84_64, &ctx, &grid, &mut martini);

        assert_eq!(from_pixels.geometry.indices, from_grid.geometry.indices);
        assert_eq!(from_pixels.heights.len(), from_grid.heights.len());
        for (a, b) in from_pixels.heights.iter().zip(&from_grid.heights) {
            assert!((a - b).abs() < 1e-3, "{a} vs {b}");
        }
        for (a, b) in from_pixels
            .geometry
            .vertices
            .iter()
            .zip(&from_grid.geometry.vertices)
        {
            assert!((a - b).abs() < 1e-2, "{a} vs {b}");
        }
    }

    /// The height cache flag follows the cache: false until a height read
    /// decodes the DEM, true after it, false again once the data is
    /// destroyed.
    #[test]
    fn the_height_cache_flag_follows_a_read_and_destroy() {
        use bevy_ecs::{system::SystemState, world::World};
        use navara_buffer_store::BufferStore;
        use navara_data_requester::{DataRequester, DataRequesterExtension};

        use crate::{TerrainDataRequesterMarker, TileTerrainDataRequesterQuery};

        let mut world = World::new();
        let mut buf = BufferStore::default();
        // A 2x2 Mapbox DEM, every pixel at 0 m.
        let pixel = [1u8, 134, 160, 255];
        let bytes = buf.new_u8(pixel.repeat(4));
        let tile = TerrainTile::new(TileXYZ { x: 0, y: 0, z: 0 }, 0., 0.);
        let requester = world
            .spawn((
                TerrainDataRequesterMarker(Default::default()),
                DataRequester::new(bytes, String::new(), DataRequesterExtension::Png),
            ))
            .id();
        let mut state: SystemState<TileTerrainDataRequesterQuery> = SystemState::new(&mut world);
        let requesters = state.get(&world).unwrap();
        let mut data = RasterDEMData::new(MAPBOX_ELEVATION_DECODER);
        data.data_requester_entity_id = Some(requester);

        assert!(!data.has_height_cache());
        let point = LngLat {
            lng: Angle::new(0.1),
            lat: Angle::new(0.1),
        };
        let height = data.compute_height_at_point(&tile.extent, &mut buf, &requesters, &point);
        assert!(height.is_some_and(|h| h.abs() < 1.), "{height:?}");
        assert!(data.has_height_cache());
        data.destroy(&mut buf);
        assert!(!data.has_height_cache());
    }

    #[test]
    fn it_should_sample_dem_grid_height() {
        let tile = TerrainTile::new(TileXYZ { x: 3, y: 1, z: 2 }, 0., 0.);
        #[rustfmt::skip]
        let heights = &[
            0., 1., 2., 3.,
            4., 5., 6., 7.,
            8., 9., 10., 11.,
            12., 13., 14., 15.,
        ];
        let result = sample_dem_grid_height(
            &tile.extent,
            heights,
            &LngLat {
                lng: Angle::new(2.5),
                lat: Angle::new(0.5),
            },
        );

        // The point falls between the samples valued 5 and 6, nearer to 6.
        // The lookup used to round to the nearest sample and return exactly 6;
        // it now interpolates, so it lands between the two.
        let height = result.unwrap();
        assert!(height > 5. && height < 6., "{height}");
    }

    #[test]
    fn it_should_interpolate_between_samples() {
        let tile = TerrainTile::new(TileXYZ { x: 3, y: 1, z: 2 }, 0., 0.);
        #[rustfmt::skip]
        let heights = &[
            0., 1., 2., 3.,
            4., 5., 6., 7.,
            8., 9., 10., 11.,
            12., 13., 14., 15.,
        ];
        // Sweep west to east across the tile: the height must rise smoothly
        // rather than holding one sample's value and stepping to the next.
        let sample = |lng: f64| {
            sample_dem_grid_height(
                &tile.extent,
                heights,
                &LngLat {
                    lng: Angle::new(lng),
                    lat: Angle::new(0.5),
                },
            )
            .unwrap()
        };

        let west = tile.extent.west.val();
        let east = tile.extent.east.val();
        let mut previous = sample(west);
        let mut moved = false;
        for step in 1..=200 {
            let lng = west + (east - west) * (step as f64 / 200.);
            let height = sample(lng);
            // Four samples across the tile, so a full step would be 1.0.
            assert!(
                (height - previous).abs() < 0.2,
                "step of {} at lng {lng}",
                height - previous
            );
            if height != previous {
                moved = true;
            }
            previous = height;
        }
        assert!(moved, "the sampled height never changed across the tile");
    }

    /// A tile's height range is the span of its mesh's vertex heights on
    /// either side of sea level, so a sea floor's range ends below 0. Flat
    /// grids take the subdivided-plane path, relief grids martini's.
    #[test]
    fn height_range_is_the_span_of_the_vertex_heights() {
        let width = 16usize;
        // Deep enough that martini keeps the relief rather than a plane.
        let tile = TerrainTile::new(
            TileXYZ {
                x: 3620,
                y: 1636,
                z: 12,
            },
            0.,
            0.,
        );
        let ctx = TerrainConstructContext {
            coords: tile.coords,
            extent: tile.extent,
            max_height: tile.max_height,
        };
        let data = RasterDEMData::new(MAPBOX_ELEVATION_DECODER);
        let relief = |base: f32| -> Vec<f32> {
            (0..width * width)
                .map(|i| {
                    let (x, y) = ((i % width) as f32, (i / width) as f32);
                    base + (x * 0.7).sin() * 300. + (y * 0.4).cos() * 200.
                })
                .collect()
        };
        for (label, grid, flat) in [
            ("sea floor", relief(-3600.), false),
            ("coast", relief(0.), false),
            ("land", relief(2000.), false),
            ("flat sea floor", vec![-3580.; width * width], true),
            ("flat land", vec![120.; width * width], true),
        ] {
            let mut martini = Martini::new(width as u32 + 1);
            let mesh = data.construct_terrain_mesh_from_grid(WGS84_64, &ctx, &grid, &mut martini);

            // The plane path subdivides the tile into 16 × 16 cells.
            assert_eq!(mesh.heights.len() == 17 * 17, flat, "{label}");
            let span = mesh
                .heights
                .iter()
                .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), &h| {
                    (lo.min(h as f64), hi.max(h as f64))
                });
            assert_eq!((mesh.min_height, mesh.max_height), span, "{label}");
        }
    }
}
