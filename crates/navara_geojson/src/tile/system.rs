use bevy_ecs::prelude::*;
use navara_feature_component::{batch::BatchedFeature, id::FeatureId};
use navara_geojson_vt::{GeoJsonVt, Options as GeoJsonVtOptions};
use navara_layer::{GeoJsonLayer, LayerId};
use navara_material::Appearance;
use navara_source::{GeoJsonData, GeoJsonSource, Source, SourceStore};
use navara_tile_component::VectorTileQuadtree;
use navara_vector_tile::{
    LayerResources, RenderedTile, SourceId, TileCacheManager, TileSource, TraversalConfig,
    VectorTileSourceCache, VectorTileSourceResources,
};

use navara_geometry::DEFAULT_POLYLINE_GRANULARITY_METERS;

use super::densify::densify_geojson;
use super::source::GeoJsonTileSource;

/// A layer drawn through a tiled index, built with this clip buffer, in tile
/// units ([`index_buffer`]).
#[derive(Component)]
pub(crate) struct Tiled {
    buffer: u32,
}

/// `None` when no polygon or polyline appearance takes the tiled path,
/// otherwise whether any tiled one is geodesic. One index serves every
/// appearance of the layer, so a single geodesic appearance densifies the
/// shared geometry.
fn tiled_geodesic(appearances: &[Appearance]) -> Option<bool> {
    appearances
        .iter()
        .filter_map(|a| match a {
            Appearance::Polygon(p) if p.clamp_to_ground || p.tiled => Some(p.geodesic),
            Appearance::Polyline(p) if p.clamp_to_ground || p.tiled => Some(p.geodesic),
            _ => None,
        })
        .reduce(|a, b| a || b)
}

/// Whether a polygon or polyline appearance draws tiles in 3D (`tiled`
/// without `clamp_to_ground`). Each such tile draws its whole clip, buffer
/// included, where its neighbour draws too.
fn draws_3d_tiles(appearances: &[Appearance]) -> bool {
    appearances.iter().any(|a| match a {
        Appearance::Polygon(p) => p.tiled && !p.clamp_to_ground,
        Appearance::Polyline(p) => p.tiled && !p.clamp_to_ground,
        _ => false,
    })
}

/// The index's clip buffer, in tile units. A layer that drapes lines (a
/// clamped polyline appearance, which also draws polygon outlines) and draws
/// no tiles in 3D ([`draws_3d_tiles`]) takes MapLibre's GeoJSON default, 1/4
/// of a tile (128 px of a 512 px tile): a line end within it of a tile edge
/// is in the clip of the tile across the edge, which draws the part of its
/// cap reaching over the edge. A draped fill ends at its polygon's edge and
/// gains nothing from it, and a wide buffer would be drawn twice where tiles
/// are drawn in 3D, so other layers keep the narrow default.
pub(crate) fn clip_buffer(appearances: &[Appearance]) -> u32 {
    let options = GeoJsonVtOptions::default();
    let drapes_lines = appearances
        .iter()
        .any(|a| matches!(a, Appearance::Polyline(p) if p.clamp_to_ground));
    if drapes_lines && !draws_3d_tiles(appearances) {
        options.extent / 4
    } else {
        options.buffer
    }
}

/// The clip buffer of a layer's index, in tile units: the source's `buffer`
/// (pixels of a 512-pixel tile, clamped to `0..=`[`GeoJsonSource::MAX_BUFFER`]
/// with NaN read as 0) when it sets one and the layer draws no tiles in 3D,
/// [`clip_buffer`] otherwise. A layer that draws tiles in 3D keeps the narrow
/// default whatever the source sets, as a wide buffer would be drawn twice.
fn index_buffer(source_buffer: Option<f64>, appearances: &[Appearance]) -> u32 {
    match source_buffer {
        Some(px) if !draws_3d_tiles(appearances) => {
            let px = if px.is_nan() {
                0.
            } else {
                px.clamp(0., GeoJsonSource::MAX_BUFFER)
            };
            let extent = f64::from(GeoJsonVtOptions::default().extent);
            (px / 512. * extent).round() as u32
        }
        _ => clip_buffer(appearances),
    }
}

/// The `buffer` of the `geojson` source `layer` reads, if it sets one.
fn source_buffer(layer: &GeoJsonLayer, source_store: &SourceStore) -> Option<f64> {
    match layer
        .source_id
        .as_deref()
        .and_then(|id| source_store.get(id))
    {
        Some(Source::GeoJson(s)) => s.buffer,
        _ => None,
    }
}

/// Marks a tiled layer whose index [`retile_geojson_on_buffer_change`] took
/// down, for [`setup_tiled_geojson`] to build again.
#[derive(Component)]
pub(crate) struct Retile;

/// Sets up tiled rendering for GeoJSON layers with clamped polygon appearances.
///
/// When a GeoJsonLayer with `clamp_to_ground` polygon is added, this system:
/// 1. Builds a GeoJsonVt spatial index from the GeoJSON data
/// 2. Creates VectorTileSourceResources for the tile pipeline
/// 3. Registers the source in VectorTileSourceCache
#[allow(clippy::type_complexity)]
pub fn setup_tiled_geojson(
    mut commands: Commands,
    geojson_layers: Query<
        (Entity, &GeoJsonLayer),
        (Or<(Changed<GeoJsonLayer>, With<Retile>)>, Without<Tiled>),
    >,
    source_store: Res<SourceStore>,
    mut source_cache: ResMut<VectorTileSourceCache>,
) {
    for (layer_entity, layer) in &geojson_layers {
        let Some(geodesic) = tiled_geodesic(&layer.appearances) else {
            continue;
        };

        // Read the inline GeoJSON live from the source; skip until a URL source
        // has been fetched and cached onto the source.
        let (geojson, line_metrics, max_zoom, source_buffer) = match layer
            .source_id
            .as_deref()
            .and_then(|id| source_store.get(id))
        {
            Some(Source::GeoJson(s)) => match &s.data {
                Some(GeoJsonData::GeoJson(g)) => (g, s.line_metrics, s.max_zoom as u32, s.buffer),
                _ => continue,
            },
            _ => continue,
        };

        // Use a much lower tolerance for layers with polyline appearances.
        // The default tolerance (2.0) aggressively simplifies lines at lower zoom
        // levels, removing intermediate points and leaving only 2-point segments.
        // These short segments render as spikes when the line width exceeds the
        // segment length.
        let has_polyline = layer
            .appearances
            .iter()
            .any(|a| matches!(a, Appearance::Polyline(_)));
        let opts = GeoJsonVtOptions {
            // Avoid to stop the tile splitting unexpectedly.
            index_max_points: 0,
            tolerance: if has_polyline { 1.0 } else { 2.0 },
            line_metrics,
            max_zoom,
            // The first pass never pre-indexes past the levels drawn.
            index_max_zoom: max_zoom.min(GeoJsonVtOptions::default().index_max_zoom),
            buffer: index_buffer(source_buffer, &layer.appearances),
            ..Default::default()
        };
        let extent = opts.extent;
        let buffer = opts.buffer;

        let densified = if geodesic {
            densify_geojson(geojson, DEFAULT_POLYLINE_GRANULARITY_METERS)
        } else {
            None
        };
        let geojson = densified.as_ref().unwrap_or(geojson);
        let vt = GeoJsonVt::new(geojson, opts);

        // GeoJSON is client-tiled from a single document, so it has data at
        // every zoom down to 0; no min-zoom floor is needed. Horizon relaxation
        // honors the layer's per-layer override, else the content-based default
        // — same treatment as MVT.
        let traversal_config = TraversalConfig::from_appearances(
            &layer.appearances,
            0,
            max_zoom as usize,
            2.0,
            GeoJsonSource::MAX_ZOOM_LIMIT,
            layer.dynamic_sse_scale,
        );
        let source_id = SourceId::new(format!("geojson:{}", layer.layer_id), traversal_config);

        let quadtree = commands
            .spawn(VectorTileQuadtree::new_with_linear_qt())
            .id();
        let tile_cache_manager = commands.spawn(TileCacheManager::default()).id();

        let source_entity = commands
            .spawn((
                VectorTileSourceResources::new(
                    source_id.clone(),
                    quadtree,
                    tile_cache_manager,
                    vec![layer_entity],
                ),
                TileSource(Box::new(GeoJsonTileSource {
                    vt,
                    extent,
                    layer_id: layer.layer_id.clone(),
                    appearances: layer.appearances.clone(),
                    line_metrics,
                    prepared: Default::default(),
                })),
            ))
            .id();

        source_cache.register_source(source_id, source_entity);

        commands
            .entity(layer_entity)
            .insert(LayerResources {
                layer_id: layer.layer_id.clone(),
                source: source_entity,
                quadtree,
                tile_cache_manager,
            })
            .insert(Tiled { buffer })
            .remove::<Retile>();
    }
}

/// Takes down a tiled layer's index when an update to the layer or its
/// source changes the clip buffer it takes ([`index_buffer`]), so that
/// [`setup_tiled_geojson`] builds it again: tiles built later follow the
/// update, and a buffer chosen for draped lines would be drawn twice where a
/// non-draped appearance draws its neighbouring tiles. An update that leaves
/// no appearance on the tiled path changes a field read only when the layer
/// is built, and [`setup_tiled_geojson`] would build nothing: the index
/// stays.
#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn retile_geojson_on_buffer_change(
    mut commands: Commands,
    layers: Query<(Entity, &GeoJsonLayer, &LayerResources, &Tiled)>,
    mut qts: Query<&mut VectorTileQuadtree>,
    tc: Query<&TileCacheManager>,
    feature_ids: Query<(&FeatureId, &LayerId)>,
    batched_features: Query<&BatchedFeature>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    mut sources: Query<&mut VectorTileSourceResources>,
    mut source_cache: ResMut<VectorTileSourceCache>,
    source_store: Res<SourceStore>,
) {
    for (layer_entity, layer, resources, tiled) in &layers {
        if tiled_geodesic(&layer.appearances).is_none()
            || tiled.buffer == index_buffer(source_buffer(layer, &source_store), &layer.appearances)
        {
            continue;
        }
        resources.destroy(
            layer_entity,
            &LayerId(layer.layer_id.clone()),
            &mut commands,
            &mut qts,
            &tc,
            &feature_ids,
            &batched_features,
            &mut rendered_tiles,
            &mut sources,
            &mut source_cache,
        );
        commands
            .entity(layer_entity)
            .remove::<(LayerResources, Tiled)>()
            .insert(Retile);
    }
}

#[cfg(test)]
mod test {
    use bevy_ecs::system::RunSystemOnce;
    use navara_geojson_vt::types::TileGeometry;
    use navara_material::{PolygonMaterial, PolylineMaterial};
    use navara_parser::geojson::GeoJson;
    use navara_source::GeoJsonSource;

    use super::*;

    fn polygon(clamp_to_ground: bool, geodesic: bool) -> Appearance {
        Appearance::Polygon(PolygonMaterial {
            clamp_to_ground,
            geodesic,
            ..Default::default()
        })
    }

    fn polyline(clamp_to_ground: bool, geodesic: bool) -> Appearance {
        Appearance::Polyline(PolylineMaterial {
            clamp_to_ground,
            geodesic,
            ..Default::default()
        })
    }

    /// Builds the tiled index of a clamped polygon layer over a source with
    /// `max_zoom`, returning the traversal's max zoom and, for the tile over
    /// the polygon at each of `zooms`, whether the first pass indexed it and
    /// whether the index has it once requested.
    fn build(max_zoom: usize, zooms: &[u32]) -> (usize, Vec<(bool, bool)>) {
        use bevy_app::{App, Update};
        use navara_parser::geojson::GeoJson;
        use navara_vector_tile::TileSource;

        let mut app = App::new();
        app.init_resource::<SourceStore>();
        app.init_resource::<VectorTileSourceCache>();
        app.add_systems(Update, setup_tiled_geojson);
        let geojson = GeoJson::from_reader(
            br#"{"type":"Polygon","coordinates":[[[139.76,35.68],[139.77,35.68],[139.77,35.69],[139.76,35.69],[139.76,35.68]]]}"#
                .as_slice(),
        )
        .unwrap();
        app.world_mut().resource_mut::<SourceStore>().add(
            "source".to_string(),
            Source::GeoJson(GeoJsonSource {
                source_id: "source".to_string(),
                data: Some(GeoJsonData::GeoJson(geojson)),
                crs: None,
                tiled: false,
                line_metrics: false,
                max_zoom,
                buffer: None,
            }),
        );
        app.world_mut().spawn(GeoJsonLayer {
            layer_id: "layer".to_string(),
            source_id: Some("source".to_string()),
            appearances: vec![polygon(true, false)],
            crs: None,
            dynamic_sse_scale: None,
        });
        app.update();

        let world = app.world_mut();
        let traversal_max_zoom = world
            .query::<&VectorTileSourceResources>()
            .single(world)
            .unwrap()
            .source_id
            .traversal_config()
            .max_zoom;
        let mut tile_source = world.query::<&mut TileSource>().single_mut(world).unwrap();
        let vt = &mut tile_source.downcast_mut::<GeoJsonTileSource>().unwrap().vt;
        // The tile over (139.765, 35.685) at each zoom, in XYZ.
        let coords = |z: u32| {
            let n = f64::from(1u32 << z);
            let x = ((139.765 + 180.) / 360. * n) as u32;
            let lat = 35.685_f64.to_radians();
            let y = ((1. - lat.tan().asinh() / std::f64::consts::PI) / 2. * n) as u32;
            (x, y)
        };
        let indexed: Vec<bool> = zooms
            .iter()
            .map(|&z| {
                let (x, y) = coords(z);
                vt.has_tile(z, x, y)
            })
            .collect();
        let tiles = zooms
            .iter()
            .zip(indexed)
            .map(|(&z, indexed)| {
                let (x, y) = coords(z);
                (indexed, vt.get_tile(z, x, y).is_some())
            })
            .collect();
        (traversal_max_zoom, tiles)
    }

    /// standard: MapLibre Style Spec sources geojson maxzoom ("Maximum zoom
    /// level at which to create vector tiles")
    /// ref: https://maplibre.org/maplibre-style-spec/sources/#geojson-maxzoom
    #[test]
    fn index_and_traversal_stop_at_the_source_max_zoom() {
        let past_max = (false, false);
        assert_eq!(build(18, &[18, 19]), (18, vec![(false, true), past_max]));
        assert_eq!(build(14, &[14, 15]), (14, vec![(false, true), past_max]));
        assert_eq!(build(24, &[24]), (24, vec![(false, true)]));
        // The first pass indexes down to 5 at most, and never past max zoom.
        assert_eq!(build(18, &[5, 6]).1, vec![(true, true), (false, true)]);
        assert_eq!(
            build(2, &[2, 3, 5]),
            (2, vec![(true, true), past_max, past_max])
        );
    }

    #[test]
    fn tiled_geodesic_resolves_per_layer() {
        // No tiled appearance: the layer is not tiled at all.
        assert_eq!(tiled_geodesic(&[polygon(false, true)]), None);
        // Every tiled appearance opts out: densification is skipped.
        let all_off = [polygon(true, false), polyline(true, false)];
        assert_eq!(tiled_geodesic(&all_off), Some(false));
        // One geodesic tiled appearance densifies the shared geometry.
        let mixed = [polygon(true, false), polyline(true, true)];
        assert_eq!(tiled_geodesic(&mixed), Some(true));
        // A non-tiled appearance does not count.
        let untiled = [polygon(true, false), polyline(false, true)];
        assert_eq!(tiled_geodesic(&untiled), Some(false));
    }

    /// A polyline that takes the tiled path without draping.
    fn tiled_polyline() -> Appearance {
        Appearance::Polyline(PolylineMaterial {
            clamp_to_ground: false,
            tiled: true,
            ..Default::default()
        })
    }

    /// A source store holding one GeoJSON line, the source `lines`.
    fn line_source(coordinates: serde_json::Value) -> SourceStore {
        line_source_with_buffer(coordinates, None)
    }

    /// [`line_source`] with the source's `buffer`.
    fn line_source_with_buffer(coordinates: serde_json::Value, buffer: Option<f64>) -> SourceStore {
        let geojson: GeoJson = serde_json::from_value(serde_json::json!({
            "type": "Feature",
            "properties": {},
            "geometry": { "type": "LineString", "coordinates": coordinates }
        }))
        .unwrap();
        let mut sources = SourceStore::new();
        sources.add(
            "lines".into(),
            Source::GeoJson(GeoJsonSource {
                source_id: "lines".into(),
                data: Some(GeoJsonData::GeoJson(geojson)),
                crs: None,
                tiled: false,
                line_metrics: false,
                max_zoom: 18,
                buffer,
            }),
        );
        sources
    }

    fn lines_layer(appearances: Vec<Appearance>) -> GeoJsonLayer {
        GeoJsonLayer {
            layer_id: "lines".into(),
            source_id: Some("lines".into()),
            appearances,
            crs: None,
            dynamic_sse_scale: None,
        }
    }

    /// The world's one tiled GeoJSON index.
    fn tile_source(world: &mut World) -> Mut<'_, TileSource> {
        let mut sources = world.query::<&mut TileSource>();
        sources.single_mut(world).unwrap()
    }

    /// `(has_start, has_end)` of each line in tile `z/x/y` of the world's
    /// tiled GeoJSON index.
    fn line_ends(world: &mut World, (z, x, y): (u32, u32, u32)) -> Vec<(bool, bool)> {
        let mut source = tile_source(world);
        let source = source.downcast_mut::<GeoJsonTileSource>().unwrap();
        let Some(tile) = source.vt.get_tile(z, x, y) else {
            return vec![];
        };
        tile.features
            .iter()
            .flat_map(|feature| match &feature.geometry {
                TileGeometry::Lines(lines) => lines
                    .iter()
                    .map(|line| (line.has_start, line.has_end))
                    .collect(),
                _ => vec![],
            })
            .collect()
    }

    /// `(has_start, has_end)` of each line in tile `z/x/y` of the index that
    /// `setup_tiled_geojson` builds for a layer of `appearances` over one line.
    fn tiled_line_ends(
        appearances: Vec<Appearance>,
        coordinates: serde_json::Value,
        tile: (u32, u32, u32),
    ) -> Vec<(bool, bool)> {
        let mut world = World::new();
        world.insert_resource(line_source(coordinates));
        world.init_resource::<VectorTileSourceCache>();
        world.spawn(lines_layer(appearances));
        world.run_system_once(setup_tiled_geojson).unwrap();
        line_ends(&mut world, tile)
    }

    #[test]
    fn a_draped_line_end_within_a_quarter_tile_is_in_the_neighbours_clip() {
        // Each line ends 1/18 of a tile east of the edge between tiles x - 1
        // and x, beyond 1/64 of a tile and within 1/4, and starts farther
        // than 1/4 of a tile from that edge. The tile west of the edge
        // holds the end, marked as the line's own, so it draws the part of the
        // cap that reaches over the edge. z8 is split on demand, past the
        // pre-indexed levels.
        let cases = [
            (serde_json::json!([[90.0, 10.0], [10.0, 10.0]]), (1, 0, 0)),
            (
                serde_json::json!([[0.5, 0.5], [0.078125, 0.5]]),
                (8, 127, 127),
            ),
        ];
        for (coordinates, tile) in cases {
            let draped = vec![polygon(true, false), polyline(true, false)];
            assert_eq!(
                tiled_line_ends(draped, coordinates.clone(), tile),
                [(false, true)],
                "{tile:?}"
            );
            // A tile of non-draped geometry keeps its whole clip, so the
            // neighbours would draw a wide buffer twice; a draped fill gains
            // nothing from a wide buffer.
            for appearances in [
                vec![tiled_polyline()],
                vec![polyline(true, false), tiled_polyline()],
                vec![polygon(true, false)],
            ] {
                assert_eq!(
                    tiled_line_ends(appearances, coordinates.clone(), tile),
                    [],
                    "{tile:?}"
                );
            }
        }
    }

    /// The clip buffer of the world's one tiled GeoJSON index, and the entity
    /// holding it.
    fn buffer_and_source(world: &mut World) -> (u32, Entity) {
        let buffer = world.query::<&Tiled>().single(world).unwrap().buffer;
        let mut sources = world.query_filtered::<Entity, With<TileSource>>();
        (buffer, sources.single(world).unwrap())
    }

    #[test]
    fn an_update_that_changes_the_clip_buffer_rebuilds_the_index() {
        use bevy_app::{App, Update};
        use navara_layer::{LayerStore, UpdateGeoJsonLayerMarker};

        use crate::system::update_geo_json_layer;
        use crate::tile::retile_geojson_on_buffer_change;

        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<VectorTileSourceCache>();
        app.insert_resource(line_source(serde_json::json!([[90.0, 10.0], [10.0, 10.0]])));
        app.add_systems(
            Update,
            (
                setup_tiled_geojson,
                update_geo_json_layer,
                retile_geojson_on_buffer_change,
            )
                .chain(),
        );
        app.world_mut()
            .spawn(lines_layer(vec![polyline(true, false)]));
        app.update();
        let (buffer, built) = buffer_and_source(app.world_mut());
        assert_eq!(buffer, 1024);

        // A change that keeps the buffer keeps the index.
        let recolored = Appearance::Polyline(PolylineMaterial {
            color: 0xff0000,
            geodesic: false,
            ..Default::default()
        });
        app.world_mut().spawn(UpdateGeoJsonLayerMarker {
            layer_id: "lines".into(),
            appearance: recolored,
        });
        app.update();
        app.update();
        assert_eq!(buffer_and_source(app.world_mut()), (1024, built));

        // A polyline drawn in 3D takes the narrow buffer: the next frame
        // builds the index again with it.
        app.world_mut().spawn(UpdateGeoJsonLayerMarker {
            layer_id: "lines".into(),
            appearance: tiled_polyline(),
        });
        app.update();
        app.update();
        let (buffer, rebuilt) = buffer_and_source(app.world_mut());
        assert_eq!(buffer, 64);
        assert_ne!(rebuilt, built);
        assert_eq!(line_ends(app.world_mut(), (1, 0, 0)), []);
    }

    /// An update that leaves no appearance on the tiled path changes a
    /// field read only when the layer is built: the index it was built with
    /// stays, where taking it down would leave the layer blank.
    #[test]
    fn an_update_that_leaves_the_layer_untiled_keeps_the_index() {
        use bevy_app::{App, Update};
        use navara_layer::{LayerStore, UpdateGeoJsonLayerMarker};

        use crate::system::update_geo_json_layer;
        use crate::tile::retile_geojson_on_buffer_change;

        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<VectorTileSourceCache>();
        app.insert_resource(line_source(serde_json::json!([[90.0, 10.0], [10.0, 10.0]])));
        app.add_systems(
            Update,
            (
                setup_tiled_geojson,
                update_geo_json_layer,
                retile_geojson_on_buffer_change,
            )
                .chain(),
        );
        app.world_mut()
            .spawn(lines_layer(vec![polyline(true, false)]));
        app.update();
        let built = buffer_and_source(app.world_mut());

        app.world_mut().spawn(UpdateGeoJsonLayerMarker {
            layer_id: "lines".into(),
            appearance: polyline(false, false),
        });
        app.update();
        app.update();
        assert_eq!(buffer_and_source(app.world_mut()), built);
    }

    /// standard: MapLibre Style Spec sources geojson buffer
    /// ref: https://maplibre.org/maplibre-style-spec/sources/#geojson-buffer
    #[test]
    fn a_source_buffer_sets_the_clip_of_a_layer_that_draws_no_tiles_in_3d() {
        // The end lies 1/18 of a tile east of the edge between z1 tiles 0 and 1.
        let line = || serde_json::json!([[90.0, 10.0], [10.0, 10.0]]);
        let built = |buffer, appearances| {
            let mut world = World::new();
            world.insert_resource(line_source_with_buffer(line(), buffer));
            world.init_resource::<VectorTileSourceCache>();
            world.spawn(lines_layer(appearances));
            world.run_system_once(setup_tiled_geojson).unwrap();
            let ends = line_ends(&mut world, (1, 0, 0));
            (buffer_and_source(&mut world).0, ends)
        };
        // 8 px of a 512 px tile is 64 of 4096: a draped line gets no wider clip.
        assert_eq!(built(Some(8.), vec![polyline(true, false)]), (64, vec![]));
        // 128 px is 1/4 of a tile, for a draped fill too.
        assert_eq!(
            built(Some(128.), vec![polygon(true, false)]),
            (1024, vec![(false, true)])
        );
        // 512 px is a whole tile, the most it takes.
        assert_eq!(built(Some(512.), vec![polyline(true, false)]).0, 4096);
        // 0 keeps nothing past the tile.
        assert_eq!(built(Some(0.), vec![polyline(true, false)]), (0, vec![]));
        // A layer that draws tiles in 3D keeps the narrow default: each of its
        // tiles draws its whole clip where its neighbour draws too.
        for appearances in [
            vec![tiled_polyline()],
            vec![polyline(true, false), tiled_polyline()],
        ] {
            assert_eq!(built(Some(128.), appearances), (64, vec![]));
        }
    }

    #[test]
    fn a_source_buffer_is_clamped_to_the_range_it_takes() {
        let draped = || vec![polyline(true, false)];
        for (px, buffer) in [
            (-3., 0),
            (f64::NAN, 0),
            (f64::NEG_INFINITY, 0),
            (600., 4096),
            (f64::INFINITY, 4096),
            (10.125, 81),
        ] {
            assert_eq!(index_buffer(Some(px), &draped()), buffer, "{px}");
        }
        assert_eq!(index_buffer(None, &draped()), 1024);
        // Neither draws tiles in 3D with more than the narrow default.
        let tiled_polygon = Appearance::Polygon(PolygonMaterial {
            clamp_to_ground: false,
            tiled: true,
            ..Default::default()
        });
        for appearance in [tiled_polyline(), tiled_polygon] {
            assert_eq!(index_buffer(Some(600.), &[appearance]), 64);
        }
        // A polygon or polyline drawn in 3D without tiles draws no tiles.
        for appearance in [polygon(false, false), polyline(false, false)] {
            let layer = [polyline(true, false), appearance];
            assert_eq!(index_buffer(None, &layer), 1024);
            assert_eq!(index_buffer(Some(128.), &layer), 1024);
        }
    }

    #[test]
    fn a_source_buffer_update_rebuilds_the_index() {
        use bevy_app::{App, Update};

        use crate::tile::retile_geojson_on_buffer_change;

        let line = || serde_json::json!([[90.0, 10.0], [10.0, 10.0]]);
        let mut app = App::new();
        app.init_resource::<VectorTileSourceCache>();
        app.insert_resource(line_source(line()));
        app.add_systems(
            Update,
            (setup_tiled_geojson, retile_geojson_on_buffer_change).chain(),
        );
        app.world_mut()
            .spawn(lines_layer(vec![polyline(true, false)]));
        app.update();
        let (buffer, built) = buffer_and_source(app.world_mut());
        assert_eq!(buffer, 1024);

        let source = line_source_with_buffer(line(), Some(8.))
            .get("lines")
            .unwrap()
            .clone();
        app.world_mut()
            .resource_mut::<SourceStore>()
            .update("lines".into(), source);
        app.update();
        app.update();
        let (buffer, rebuilt) = buffer_and_source(app.world_mut());
        assert_eq!(buffer, 64);
        assert_ne!(rebuilt, built);
    }
}
