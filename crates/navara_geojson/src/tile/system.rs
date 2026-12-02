use bevy_ecs::prelude::*;
use navara_geojson_vt::{GeoJsonVt, Options as GeoJsonVtOptions};
use navara_layer::GeoJsonLayer;
use navara_material::Appearance;
use navara_source::{GeoJsonData, GeoJsonSource, Source, SourceStore};
use navara_tile_component::VectorTileQuadtree;
use navara_vector_tile::{
    LayerResources, SourceId, TileCacheManager, TileSource, TraversalConfig, VectorTileSourceCache,
    VectorTileSourceResources,
};

use navara_geometry::DEFAULT_POLYLINE_GRANULARITY_METERS;

use super::densify::densify_geojson;
use super::source::GeoJsonTileSource;

#[derive(Component)]
pub(crate) struct Tiled;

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

/// Sets up tiled rendering for GeoJSON layers with clamped polygon appearances.
///
/// When a GeoJsonLayer with `clamp_to_ground` polygon is added, this system:
/// 1. Builds a GeoJsonVt spatial index from the GeoJSON data
/// 2. Creates VectorTileSourceResources for the tile pipeline
/// 3. Registers the source in VectorTileSourceCache
#[allow(clippy::type_complexity)]
pub fn setup_tiled_geojson(
    mut commands: Commands,
    geojson_layers: Query<(Entity, &GeoJsonLayer), (Changed<GeoJsonLayer>, Without<Tiled>)>,
    source_store: Res<SourceStore>,
    mut source_cache: ResMut<VectorTileSourceCache>,
) {
    for (layer_entity, layer) in &geojson_layers {
        let Some(geodesic) = tiled_geodesic(&layer.appearances) else {
            continue;
        };

        // Read the inline GeoJSON live from the source; skip until a URL source
        // has been fetched and cached onto the source.
        let (geojson, line_metrics, max_zoom) = match layer
            .source_id
            .as_deref()
            .and_then(|id| source_store.get(id))
        {
            Some(Source::GeoJson(s)) => match &s.data {
                Some(GeoJsonData::GeoJson(g)) => (g, s.line_metrics, s.max_zoom as u32),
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
            ..Default::default()
        };
        let extent = opts.extent;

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
            .insert(Tiled);
    }
}

#[cfg(test)]
mod test {
    use navara_material::{PolygonMaterial, PolylineMaterial};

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
}
