use bevy_app::prelude::*;
use bevy_ecs::schedule::IntoScheduleConfigs;
use bevy_ecs::system::Commands;
use navara_buffer_store::BufferStorePlugin;
use navara_camera::CameraPlugin;
use navara_cesium3dtiles::Cesium3dTilesPlugin;
use navara_data_requester::DataRequesterPlugin;
use navara_event::EventPlugin;
use navara_feature::{FeaturePlugin, FeatureTransferSet, UpdatePolygonSet};
use navara_fog::FogPlugin;
use navara_frame::FramePlugin;
use navara_geojson::GeoJsonPlugin;
use navara_globe::GlobePlugin;
use navara_input::InputPlugin;
use navara_layer_event::LayerPlugin;
use navara_memory::{MemoryAccountingSet, MemoryPlugin, PendingEvictionResetSet};
use navara_mesh::{MeshPlugin, remove_removed_mesh};
use navara_mvt::MvtPlugin;
use navara_occluder::OccluderPlugin;
use navara_pmtiles::PmTilesPlugin;
use navara_source::SourcePlugin;
use navara_texture_fragment::TextureFragmentPlugin;
use navara_tile::{TilePlugin, TileSet};
use navara_vector_tile::{VectorTilePlugin, VectorTileSet};
use navara_window::WindowPlugin;
use navara_worker::WorkerPlugin;

pub struct Plugin;

impl bevy_app::Plugin for Plugin {
    fn build(&self, app: &mut App) {
        // bevy plugins
        #[cfg(feature = "debug")]
        app.add_plugins(bevy_log::LogPlugin::default());

        // custom plugins
        app.add_plugins(FramePlugin);
        app.add_plugins(GlobePlugin);
        app.add_plugins(BufferStorePlugin);
        app.add_plugins(MemoryPlugin);
        app.add_plugins(InputPlugin);
        app.add_plugins(EventPlugin);
        app.add_plugins(TextureFragmentPlugin);
        app.add_plugins(DataRequesterPlugin);
        app.add_plugins(MeshPlugin);
        app.add_plugins(WindowPlugin);
        app.add_plugins(CameraPlugin);
        app.add_plugins(FogPlugin);
        app.add_plugins(OccluderPlugin);
        app.add_plugins(SourcePlugin);
        app.add_plugins(LayerPlugin);
        app.add_plugins(FeaturePlugin);
        app.add_plugins(GeoJsonPlugin);
        app.add_plugins(TilePlugin);
        app.add_plugins(Cesium3dTilesPlugin);
        app.add_plugins(VectorTilePlugin);
        app.add_plugins(MvtPlugin);
        app.add_plugins(PmTilesPlugin);
        app.add_plugins(WorkerPlugin);

        // The draped-vector traverse reads the terrain quadtree by extent to keep its
        // SSE in step with the terrain's subdivision (like raster). Run it after the
        // terrain/raster `TileSet` so it sees this frame's rendered terrain tiles.
        app.configure_sets(Update, VectorTileSet::Process.after(TileSet));

        // Layer add/update/delete events must apply BEFORE the tile pipeline
        // runs, so `sync_terrain_layer_changes` observes `Added<TerrainLayer>`
        // in the same frame `update_terrain` first traverses with the new
        // layer. Without this the spawn can land between the two (schedule
        // ambiguity), and the one-frame-late teardown destroys in-flight DEM
        // requesters whose re-created shared-fetch consumers then wait forever
        // (terrain never renders when the DEM source lacks low-zoom tiles).
        app.configure_sets(Update, navara_layer_event::LayerEventSet.before(TileSet));

        // A layer update (in `VectorTileSet::Prepare`) applies to the
        // `LayerStore`'s features, so it must see a feature transferred in the
        // same frame: the transfer lists it there at once but spawns its
        // `RenderableFeature`, with the material it had, only by command.
        app.configure_sets(Update, FeatureTransferSet.before(VectorTileSet::Prepare));
        // A layer update hands a polygon its material as an `UpdatePolygon`
        // spawned by command: applying it after the update lands it in the
        // same frame as the other features' materials.
        app.configure_sets(Update, UpdatePolygonSet.after(VectorTileSet::Prepare));

        // The deferred-eviction credit (`pending_evicted_gpu_bytes`) must be
        // cleared only AFTER the previous frame's evicted meshes are despawned
        // (firing their `TileCost` hooks, so `gpu_bytes_est` already reflects
        // the eviction). The reset system is registered by `MemoryPlugin` in
        // its own set; only here are both crates in scope to order it.
        app.configure_sets(
            PreUpdate,
            PendingEvictionResetSet.after(remove_removed_mesh),
        );

        // custom systems
        app.add_systems(Startup, startup);
        app.add_systems(Update, update);
        // Fold the per-layer retention pools into the ledger each frame so the
        // load gate / pressure controller can exclude the evictable cache from
        // the budget decision (see `MemoryLedger::hard_usage`).
        app.add_systems(
            PostUpdate,
            crate::sync_retained_bytes.in_set(MemoryAccountingSet),
        );
    }
}

fn startup(mut _commands: Commands) {
    // TODO
}

fn update() {
    // TODO
}

#[cfg(test)]
mod test {
    use core::any::TypeId;

    use bevy_ecs::schedule::{ApplyDeferred, Schedule, SystemSet};
    use navara_feature_component::render::RenderableFeature;
    use navara_layer::{LayerStore, UpdateMvtLayerMarker};
    use navara_material::{Appearance, PolygonMaterial};

    use super::*;

    fn update_schedule(app: &mut crate::App) -> &Schedule {
        app.update(0.);
        app.app.get_schedule(Update).unwrap()
    }

    /// Every system of `first` runs before every system of `then`, with a sync
    /// point between, so `then` sees what `first` spawned by command.
    fn assert_runs_before(schedule: &Schedule, first: impl SystemSet, then: impl SystemSet) {
        let graph = schedule.graph();
        let first = graph.systems_in_set(first.intern()).unwrap().clone();
        let then = graph.systems_in_set(then.intern()).unwrap().clone();
        assert!(!first.is_empty() && !then.is_empty());
        // Unordered systems that access the same data are listed as conflicts.
        for (a, b, _) in graph.conflicting_systems().iter() {
            assert!(
                !(first.contains(a) && then.contains(b) || first.contains(b) && then.contains(a)),
                "{first:?} and {then:?} are not ordered"
            );
        }
        let systems: Vec<_> = schedule.systems().unwrap().collect();
        let index = |key| systems.iter().position(|(k, _)| *k == key).unwrap();
        let last_first = first.iter().map(|k| index(*k)).max().unwrap();
        let first_then = then.iter().map(|k| index(*k)).min().unwrap();
        assert!(last_first < first_then);
        assert!(
            systems[last_first..first_then]
                .iter()
                .any(|(_, s)| s.system_type() == TypeId::of::<ApplyDeferred>())
        );
    }

    #[test]
    fn layer_updates_run_after_the_feature_transfer() {
        let mut app = crate::App::new();
        let schedule = update_schedule(&mut app);
        assert_runs_before(schedule, FeatureTransferSet, VectorTileSet::Prepare);
        assert_runs_before(schedule, VectorTileSet::Prepare, UpdatePolygonSet);
    }

    /// A polygon takes a layer update in the frame of the update, as the other
    /// features do.
    #[test]
    fn polygon_takes_a_layer_update_in_the_same_frame() {
        const NEW: u32 = 0x00ff00;
        let mut app = crate::App::new();
        app.update(0.);
        let world = app.app.world_mut();
        let batched_feature = world.spawn_empty().id();
        let polygon = world
            .spawn(RenderableFeature::Polygon {
                coordinates: navara_math::Vec3::ZERO,
                crs: navara_core::CRS::Geocentric,
                active: true,
                material: PolygonMaterial::default(),
                geometry: Default::default(),
                outline_geometry: None,
                transform: navara_math::Transform::default(),
                feature_id: batched_feature,
                render_info: Default::default(),
                extent: None,
                bounding_sphere: None,
                feature_batch_id: 0,
                batch_length: 0,
            })
            .id();
        world
            .resource_mut::<LayerStore>()
            .add("layer".to_string(), polygon);
        world.spawn(UpdateMvtLayerMarker {
            layer_id: "layer".to_string(),
            appearance: Appearance::Polygon(PolygonMaterial {
                color: NEW,
                ..Default::default()
            }),
        });

        app.update(0.);

        let Some(RenderableFeature::Polygon { material, .. }) =
            app.app.world().get::<RenderableFeature>(polygon)
        else {
            panic!("the polygon is gone");
        };
        assert_eq!(material.color, NEW);
    }

    /// The traversal max zoom of each tiled index built for `layer`.
    fn geojson_max_zooms(app: &mut crate::App) -> Vec<usize> {
        let world = app.app.world_mut();
        world
            .query::<&navara_vector_tile::VectorTileSourceResources>()
            .iter(world)
            .filter(|r| r.source_id.key == "geojson:layer")
            .map(|r| r.source_id.traversal_config().max_zoom)
            .collect()
    }

    /// A source update with another GeoJSON `max_zoom` reloads the layer, whose
    /// tiled index is then built for the new value.
    #[test]
    fn geojson_source_update_rebuilds_the_layer_for_its_max_zoom() {
        use navara_layer::{GeoJsonLayer, LayerDescription};
        use navara_parser::geojson::GeoJson;
        use navara_source::{GeoJsonData, GeoJsonSource, Source};

        let source = |max_zoom| {
            let geojson = GeoJson::from_reader(
                br#"{"type":"Polygon","coordinates":[[[139.76,35.68],[139.77,35.68],[139.77,35.69],[139.76,35.69],[139.76,35.68]]]}"#
                    .as_slice(),
            )
            .unwrap();
            Source::GeoJson(GeoJsonSource {
                source_id: "source".to_string(),
                data: Some(GeoJsonData::GeoJson(geojson)),
                crs: None,
                tiled: false,
                line_metrics: false,
                max_zoom,
            })
        };
        let mut app = crate::App::new();
        app.add_source("source", source(18));
        app.link_layer_source("layer", "source");
        app.add_layer(
            "layer",
            LayerDescription::GeoJson(Box::new(GeoJsonLayer {
                layer_id: "layer".to_string(),
                source_id: Some("source".to_string()),
                appearances: vec![Appearance::Polygon(PolygonMaterial {
                    clamp_to_ground: true,
                    ..Default::default()
                })],
                crs: None,
                dynamic_sse_scale: None,
            })),
        );
        for frame in 0..3 {
            app.update(f64::from(frame));
        }
        assert_eq!(geojson_max_zooms(&mut app), vec![18]);

        app.update_source("source", source(14));
        for frame in 3..13 {
            app.update(f64::from(frame));
        }
        assert_eq!(geojson_max_zooms(&mut app), vec![14]);
    }
}
