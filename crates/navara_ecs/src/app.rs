use bevy_app::prelude::*;
use bevy_ecs::schedule::IntoScheduleConfigs;
use bevy_ecs::system::Commands;
use navara_buffer_store::BufferStorePlugin;
use navara_camera::{CameraPlugin, CameraSet};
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
use navara_tile::{CameraTerrainSet, TilePlugin, TileSet};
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

        // The tile traversals see the camera as this frame's step and lift
        // left it: between `CameraSet::Update` and `CameraSet::Lift` the
        // camera stands at the pose asked for, without its lift.
        app.configure_sets(Update, TileSet.after(CameraSet::Lift));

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
        // A camera event in the frame a terrain layer is added sees the layer
        // (a `setCamera` below the ellipsoid keeps its height).
        app.configure_sets(
            Update,
            navara_layer_event::LayerEventSet.before(CameraTerrainSet),
        );

        // A layer update (in `VectorTileSet::Prepare`) applies to the
        // `LayerStore`'s features, so it must see a feature transferred in the
        // same frame: the transfer lists it there at once but spawns its
        // `RenderableFeature`, with the material it had, only by command.
        app.configure_sets(Update, FeatureTransferSet.before(VectorTileSet::Prepare));
        // A layer update hands a polygon its material as an `UpdatePolygon`
        // spawned by command: applying it after the update lands it in the
        // same frame as the other features' materials.
        app.configure_sets(Update, UpdatePolygonSet.after(VectorTileSet::Prepare));
        // The features of a pooled tile the traversal reaches again wake in
        // `clear_caches` (`VectorTileSet::Process`) by command: the
        // `emit_dormant_change` of an `UpdatePolygon` applied after the wake
        // would put a feature in view back to sleep.
        app.configure_sets(Update, UpdatePolygonSet.before(VectorTileSet::Process));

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

    /// `then` is declared to run after `first`, not ordered by chance.
    fn assert_declared_before(schedule: &Schedule, first: impl SystemSet, then: impl SystemSet) {
        let graph = schedule.graph();
        let key = |set: bevy_ecs::schedule::InternedSystemSet| {
            bevy_ecs::schedule::NodeId::Set(graph.system_sets.get_key(set).unwrap())
        };
        let (first, then) = (key(first.intern()), key(then.intern()));
        assert!(
            graph.dependency().graph().contains_edge(first, then),
            "{first:?} is not declared to run before {then:?}"
        );
    }

    /// The camera's step, the ground under it and its lift run in that
    /// order, and the tile traversals after them, so no traversal sees the
    /// camera without its lift.
    #[test]
    fn the_tile_traversals_see_the_camera_lifted() {
        let mut app = crate::App::new();
        let schedule = update_schedule(&mut app);
        assert_declared_before(schedule, CameraSet::Update, CameraSet::Ground);
        assert_declared_before(schedule, CameraSet::Ground, CameraSet::Lift);
        assert_declared_before(schedule, CameraSet::Lift, TileSet);
    }

    /// The camera learns of a terrain layer the layer events spawned in the
    /// same frame, before its step.
    #[test]
    fn the_camera_sees_a_terrain_layer_added_in_the_same_frame() {
        let mut app = crate::App::new();
        let schedule = update_schedule(&mut app);
        assert_runs_before(
            schedule,
            navara_layer_event::LayerEventSet,
            CameraTerrainSet,
        );
        assert_declared_before(schedule, CameraTerrainSet, CameraSet::Update);
    }

    /// Adds `source` and `layer` "L" on it, then updates the source to
    /// `updated` as `navara_wasm`'s `update_source` does: the source, then a
    /// reset of every layer that references it. `frames_between` frames run
    /// between the add and the update, and 10 after it. Returns the app and
    /// the layer's entity at the update, if it had spawned.
    fn update_the_source_of_a_new_layer(
        source: navara_source::Source,
        layer: navara_layer::LayerDescription,
        updated: navara_source::Source,
        frames_between: usize,
    ) -> (crate::App, Option<bevy_ecs::entity::Entity>) {
        let mut app = crate::App::new();
        let source_id = source.source_id().to_owned();
        app.add_source(&source_id, source);
        app.add_layer("L", layer);
        app.link_layer_source("L", &source_id);
        for _ in 0..frames_between {
            app.update(0.);
        }
        let world = app.app.world_mut();
        let before = world
            .query::<(bevy_ecs::entity::Entity, &navara_layer_event::LiveLayer)>()
            .iter(world)
            .find(|(_, l)| l.0 == "L")
            .map(|(e, _)| e);

        app.update_source(&source_id, updated);
        for layer_id in app.layers_for_source(&source_id) {
            let desc = app.get_layer_description(&layer_id).unwrap();
            app.reset_layer(&layer_id, desc);
        }
        for _ in 0..10 {
            app.update(0.);
        }
        (app, before)
    }

    /// Layer "L" is back after its reset: one entity of `C`, not the one
    /// `before` the reset, its index kept, and no reload pending.
    fn assert_layer_back<C: bevy_ecs::component::Component>(
        (mut app, before): (crate::App, Option<bevy_ecs::entity::Entity>),
        layer_id: impl Fn(&C) -> &str,
    ) {
        assert!(app.get_layer_index("L").is_some(), "index kept");
        let world = app.app.world_mut();
        let pending = world
            .resource::<navara_layer_event::LayerReloadQueue>()
            .pending
            .len();
        assert_eq!(pending, 0, "no reload pending");
        let layers: Vec<_> = world
            .query::<(bevy_ecs::entity::Entity, &C)>()
            .iter(world)
            .filter(|(_, l)| layer_id(l) == "L")
            .map(|(e, _)| e)
            .collect();
        assert_eq!(layers.len(), 1, "one layer entity");
        assert_ne!(
            Some(layers[0]),
            before,
            "the layer was torn down and re-added"
        );
    }

    fn tiles3d_source(crs: Option<navara_core::CRS>) -> navara_source::Source {
        navara_source::Source::Tiles3d(navara_source::Tiles3dSource {
            source_id: "s".to_owned(),
            url: "https://example.com/tileset.json".to_owned(),
            crs,
            feature_id_labels: None,
        })
    }

    fn tiles3d_layer() -> navara_layer::LayerDescription {
        navara_layer::LayerDescription::Cesium3dTiles(navara_layer::Cesium3dTilesLayer {
            layer_id: "L".to_owned(),
            source_id: Some("s".to_owned()),
            appearances: vec![],
            crs: None,
        })
    }

    fn raster_source(url: &str) -> navara_source::Source {
        navara_source::Source::RasterTile(navara_source::RasterTileSource {
            source_id: "s".to_owned(),
            url: url.to_owned(),
            tms: false,
            min_zoom: 0,
            max_zoom: 10,
            overscaled_max_zoom: 10,
        })
    }

    fn raster_layer(layer_id: &str) -> navara_layer::LayerDescription {
        navara_layer::LayerDescription::Tiles(Box::new(navara_layer::TilesLayer {
            layer_id: layer_id.to_owned(),
            source_id: Some("s".to_owned()),
            appearance: Some(Appearance::TerrainTile(Default::default())),
            elevation_heatmap_config: None,
            hillshade_config: None,
        }))
    }

    /// A 3D Tiles source update in the same JS task as its layer's add
    /// brings the layer back once torn down; so does one a frame later.
    #[test]
    fn a_3d_tiles_source_update_right_after_the_add_brings_the_layer_back() {
        for frames_between in [1, 0] {
            let reset = update_the_source_of_a_new_layer(
                tiles3d_source(None),
                tiles3d_layer(),
                tiles3d_source(Some(navara_core::CRS::Geocentric)),
                frames_between,
            );
            assert_layer_back(reset, |l: &navara_layer::Cesium3dTilesLayer| &l.layer_id);
        }
    }

    /// A raster source update in the same JS task as its layer's add brings
    /// the layer back once torn down; so does one a frame later.
    #[test]
    fn a_raster_source_update_right_after_the_add_brings_the_layer_back() {
        for frames_between in [1, 0] {
            let reset = update_the_source_of_a_new_layer(
                raster_source("https://example.com/a/{z}/{x}/{y}.png"),
                raster_layer("L"),
                raster_source("https://example.com/b/{z}/{x}/{y}.png"),
                frames_between,
            );
            assert_layer_back(reset, |l: &navara_layer::TilesLayer| &l.layer_id);
        }
    }

    /// Raster layers A then B, each on its own source, added in one JS task;
    /// A's source is updated `frames_between` frames later, and 10 frames
    /// run. Returns A's and B's render `Order` and `get_layer_index`.
    fn raster_orders_after_updating_the_lower_source(
        frames_between: usize,
    ) -> [(usize, Option<usize>); 2] {
        let source = |id: &str, url: &str| match raster_source(url) {
            navara_source::Source::RasterTile(s) => {
                navara_source::Source::RasterTile(navara_source::RasterTileSource {
                    source_id: id.to_owned(),
                    ..s
                })
            }
            _ => unreachable!(),
        };
        let layer = |id: &str, source_id: &str| match raster_layer(id) {
            navara_layer::LayerDescription::Tiles(mut l) => {
                l.source_id = Some(source_id.to_owned());
                navara_layer::LayerDescription::Tiles(l)
            }
            _ => unreachable!(),
        };
        let mut app = crate::App::new();
        for (layer_id, source_id) in [("A", "a"), ("B", "b")] {
            app.add_source(
                source_id,
                source(source_id, "https://example.com/{z}/{x}/{y}.png"),
            );
            app.add_layer(layer_id, layer(layer_id, source_id));
            app.link_layer_source(layer_id, source_id);
        }
        for _ in 0..frames_between {
            app.update(0.);
        }
        app.update_source("a", source("a", "https://example.com/v2/{z}/{x}/{y}.png"));
        for layer_id in app.layers_for_source("a") {
            let desc = app.get_layer_description(&layer_id).unwrap();
            app.reset_layer(&layer_id, desc);
        }
        for _ in 0..10 {
            app.update(0.);
        }
        let indices = ["A", "B"].map(|id| app.get_layer_index(id));
        let world = app.app.world_mut();
        let mut orders = world.query::<(&navara_layer::TilesLayer, &navara_component::Order)>();
        let order = |id: &str| {
            orders
                .iter(world)
                .find(|(l, _)| l.layer_id == id)
                .map(|(_, o)| o.0)
                .unwrap()
        };
        let [a, b] = ["A", "B"].map(order);
        [(a, indices[0]), (b, indices[1])]
    }

    /// A raster layer reset keeps its place below the raster layers added
    /// after it, whether the reset comes before it got its render order (in
    /// the same task as the add, or the frame after) or later.
    #[test]
    fn a_raster_layer_reset_stays_below_the_layers_added_after_it() {
        let wrong: Vec<_> = [0, 1, 3]
            .map(|frames_between| {
                (
                    frames_between,
                    raster_orders_after_updating_the_lower_source(frames_between),
                )
            })
            .into_iter()
            .filter(|(_, [(a, index_a), (b, index_b)])| {
                !(a < b && (*index_a, *index_b) == (Some(0), Some(1)))
            })
            .collect();
        assert!(
            wrong.is_empty(),
            "(frames between, [(A order, A index), (B order, B index)]): {wrong:?}"
        );
    }

    /// Every raster layer's id and render `Order`, by `Order`.
    fn raster_orders(app: &mut crate::App) -> Vec<(usize, String)> {
        let world = app.app.world_mut();
        let mut orders: Vec<_> = world
            .query::<(&navara_layer::TilesLayer, &navara_component::Order)>()
            .iter(world)
            .map(|(l, o)| (o.0, l.layer_id.clone()))
            .collect();
        orders.sort();
        orders
    }

    fn assert_distinct_orders(orders: &[(usize, String)]) {
        assert!(
            orders.windows(2).all(|w| w[0].0 != w[1].0),
            "two raster layers share an order: {orders:?}"
        );
    }

    fn add_raster_layer(app: &mut crate::App, id: &str, source_id: &str) {
        let navara_layer::LayerDescription::Tiles(mut layer) = raster_layer(id) else {
            unreachable!()
        };
        layer.source_id = Some(source_id.to_owned());
        app.add_layer(id, navara_layer::LayerDescription::Tiles(layer));
        app.link_layer_source(id, source_id);
    }

    fn run_frames(app: &mut crate::App, n: usize) {
        for _ in 0..n {
            app.update(0.);
        }
    }

    /// Raster layers keep distinct render orders when one is deleted and added
    /// again in the task of another add, and a later add goes on top.
    #[test]
    fn a_raster_layer_deleted_and_added_again_next_to_another_add_keeps_a_distinct_order() {
        let mut app = crate::App::new();
        app.add_source("s", raster_source("https://example.com/s/{z}/{x}/{y}.png"));
        add_raster_layer(&mut app, "A", "s");
        add_raster_layer(&mut app, "X", "s");
        run_frames(&mut app, 3);
        app.delete_layer("X");
        add_raster_layer(&mut app, "X", "s");
        add_raster_layer(&mut app, "Y", "s");
        run_frames(&mut app, 3);
        add_raster_layer(&mut app, "Z", "s");
        run_frames(&mut app, 3);

        let orders = raster_orders(&mut app);
        assert_distinct_orders(&orders);
        assert_eq!(orders.last().unwrap().1, "Z", "Z on top: {orders:?}");
    }

    /// Raster layers keep distinct render orders when one is deleted and added
    /// again in the task of another layer's reset.
    #[test]
    fn a_raster_layer_deleted_and_added_again_next_to_a_reset_keeps_a_distinct_order() {
        let mut app = crate::App::new();
        let mut a_source = raster_source("https://example.com/a/{z}/{x}/{y}.png");
        if let navara_source::Source::RasterTile(s) = &mut a_source {
            s.source_id = "a".to_owned();
        }
        app.add_source("a", a_source.clone());
        app.add_source("s", raster_source("https://example.com/s/{z}/{x}/{y}.png"));
        add_raster_layer(&mut app, "A", "a");
        add_raster_layer(&mut app, "X", "s");
        run_frames(&mut app, 3);
        app.update_source("a", a_source);
        let desc = app.get_layer_description("A").unwrap();
        app.reset_layer("A", desc);
        app.delete_layer("X");
        add_raster_layer(&mut app, "X", "s");
        run_frames(&mut app, 10);

        assert_distinct_orders(&raster_orders(&mut app));
    }

    /// A raster layer deleted and added again with the same id in one JS task
    /// is replaced: the old entity is torn down and the new one kept.
    #[test]
    fn a_raster_layer_deleted_and_added_again_in_one_task_is_replaced() {
        let mut app = crate::App::new();
        app.add_source("s", raster_source("https://example.com/a/{z}/{x}/{y}.png"));
        for id in ["A", "L", "C"] {
            app.add_layer(id, raster_layer(id));
            app.link_layer_source(id, "s");
        }
        for _ in 0..3 {
            app.update(0.);
        }
        let entities = |app: &mut crate::App, id: &str| {
            let world = app.app.world_mut();
            world
                .query::<(bevy_ecs::entity::Entity, &navara_layer::TilesLayer)>()
                .iter(world)
                .filter(|(_, l)| l.layer_id == id)
                .map(|(e, _)| e)
                .collect::<Vec<_>>()
        };
        let old = entities(&mut app, "L");

        app.delete_layer("L");
        app.add_layer("L", raster_layer("L"));
        app.link_layer_source("L", "s");
        for _ in 0..5 {
            app.update(0.);
        }

        let new = entities(&mut app, "L");
        assert_eq!(new.len(), 1, "one L entity");
        assert_ne!(new, old, "the old L is torn down");
        for id in ["A", "C"] {
            assert_eq!(entities(&mut app, id).len(), 1, "{id} kept");
        }
    }

    /// `source` under the id `id`.
    fn with_source_id(mut source: navara_source::Source, id: &str) -> navara_source::Source {
        match &mut source {
            navara_source::Source::RasterTile(s) => s.source_id = id.to_owned(),
            navara_source::Source::Tiles3d(s) => s.source_id = id.to_owned(),
            _ => unreachable!(),
        }
        source
    }

    /// `layer` on the source `source_id`.
    fn on_source(
        mut layer: navara_layer::LayerDescription,
        source_id: &str,
    ) -> navara_layer::LayerDescription {
        match &mut layer {
            navara_layer::LayerDescription::Tiles(l) => l.source_id = Some(source_id.to_owned()),
            navara_layer::LayerDescription::Cesium3dTiles(l) => {
                l.source_id = Some(source_id.to_owned())
            }
            _ => unreachable!(),
        }
        layer
    }

    /// `navara_wasm`'s `update_layer` with a payload naming another source:
    /// a layer the store does not hold is left alone, a stored one is
    /// re-linked and reset with `desc`.
    fn re_point(
        app: &mut crate::App,
        layer_id: &str,
        source_id: &str,
        desc: navara_layer::LayerDescription,
    ) {
        if app.get_layer_type(layer_id).is_none() {
            return;
        }
        app.unlink_layer_source(layer_id);
        app.link_layer_source(layer_id, source_id);
        app.reset_layer(layer_id, desc);
    }

    /// Layer "L" of each kind, drawn on source "a" with source "b" beside it.
    fn layer_l_on_source_a() -> [(&'static str, crate::App, navara_layer::LayerDescription); 2] {
        [
            (
                "raster",
                raster_source("https://example.com/{z}/{x}/{y}.png"),
                raster_layer("L"),
            ),
            ("3D Tiles", tiles3d_source(None), tiles3d_layer()),
        ]
        .map(|(kind, source, layer)| {
            let mut app = crate::App::new();
            for id in ["a", "b"] {
                app.add_source(id, with_source_id(source.clone(), id));
            }
            app.add_layer("L", on_source(layer.clone(), "a"));
            app.link_layer_source("L", "a");
            run_frames(&mut app, 3);
            (kind, app, layer)
        })
    }

    /// A deleted layer has no index from its delete on, in the same JS task
    /// too, for raster and for 3D Tiles.
    #[test]
    fn a_deleted_layer_has_no_index_in_the_task_of_its_delete() {
        let left: Vec<_> = layer_l_on_source_a()
            .map(|(kind, mut app, _)| {
                assert!(app.get_layer_index("L").is_some(), "{kind}: index before");
                app.delete_layer("L");
                (kind, app.get_layer_index("L"), app.get_layer_type("L"))
            })
            .into_iter()
            .filter(|(_, index, layer_type)| index.is_some() || layer_type.is_some())
            .collect();
        assert!(left.is_empty(), "(kind, index, type): {left:?}");
    }

    /// A layer deleted and then re-pointed at another source in the same JS
    /// task (`layer.delete()`, then `layer.update({ source })`) stays
    /// deleted: no layer entity, description, index, source link or pending
    /// reload is left, for raster and for 3D Tiles.
    #[test]
    fn a_layer_deleted_then_re_pointed_in_one_task_stays_deleted() {
        let mut wrong = vec![];
        for (kind, mut app, layer) in layer_l_on_source_a() {
            app.delete_layer("L");
            re_point(&mut app, "L", "b", on_source(layer, "b"));
            run_frames(&mut app, 10);

            let world = app.app.world_mut();
            let entities = world
                .query::<&navara_layer_event::LiveLayer>()
                .iter(world)
                .filter(|l| l.0 == "L")
                .count();
            let pending = world
                .resource::<navara_layer_event::LayerReloadQueue>()
                .pending
                .len();
            let left = (
                entities,
                app.get_layer_description("L").is_some(),
                app.get_layer_index("L"),
                app.layers_for_source("b"),
                pending,
            );
            if left != (0, false, None, vec![], 0) {
                wrong.push((kind, left));
            }
        }
        assert!(
            wrong.is_empty(),
            "(kind, (entities, description, index, layers on b, pending reloads)): {wrong:?}"
        );
    }

    /// Two calls that tear a layer down in one JS task, deletes and resets
    /// in any order, ask for one teardown; the layer then stays only when
    /// no delete was among them.
    #[test]
    fn a_layer_is_torn_down_once_whichever_calls_ask_for_it_in_one_task() {
        #[derive(Debug, Clone, Copy)]
        enum Call {
            Delete,
            Reset,
        }
        use Call::*;
        let mut wrong = vec![];
        for calls in [
            [Reset, Reset],
            [Reset, Delete],
            [Delete, Delete],
            [Delete, Reset],
        ] {
            for (kind, mut app, _) in layer_l_on_source_a() {
                let desc = app.get_layer_description("L").unwrap();
                for call in calls {
                    match call {
                        Delete => app.delete_layer("L"),
                        Reset => app.reset_layer("L", desc.clone()),
                    }
                }
                let teardowns = app
                    .app
                    .world()
                    .resource::<bevy_ecs::message::Messages<navara_layer_event::DeleteLayerEvent>>()
                    .iter_current_update_messages()
                    .filter(|e| e.layer_id.0 == "L")
                    .count();
                run_frames(&mut app, 10);
                let world = app.app.world_mut();
                let entities = world
                    .query::<&navara_layer_event::LiveLayer>()
                    .iter(world)
                    .filter(|l| l.0 == "L")
                    .count();
                let kept = usize::from(matches!(calls, [Reset, Reset]));
                if (teardowns, entities) != (1, kept) {
                    wrong.push((calls, kind, teardowns, entities));
                }
            }
        }
        assert!(
            wrong.is_empty(),
            "(calls, kind, teardowns asked, entities left): {wrong:?}"
        );
    }

    fn quantized_mesh_source() -> navara_source::Source {
        navara_source::Source::QuantizedMesh(navara_source::QuantizedMeshSource {
            source_id: "q".to_owned(),
            url: "https://example.com/q/{z}/{x}/{y}.terrain".to_owned(),
            tiling_scheme: navara_core::TilingScheme::Geographic { tms: true },
            request_vertex_normals: false,
            request_water_mask: false,
            token: None,
            min_zoom: 0,
            max_zoom: 10,
            overscaled_max_zoom: 10,
        })
    }

    /// Deleting the only terrain layer brings the globe back to the default
    /// tiling scheme also while a reset of that layer is queued: in the task
    /// of its source update, or a frame later with the teardown done and
    /// the re-add pending.
    #[test]
    fn the_only_terrain_deleted_during_its_reset_leaves_the_default_scheme() {
        let default = navara_globe::Globe::default().tiling_scheme;
        let mut wrong = vec![];
        for frames_after_reset in [None, Some(0), Some(1)] {
            let mut app = crate::App::new();
            app.add_source("q", quantized_mesh_source());
            app.add_layer(
                "T",
                navara_layer::LayerDescription::Terrain(Box::new(navara_layer::TerrainLayer {
                    layer_id: "T".to_owned(),
                    source_id: Some("q".to_owned()),
                    terrain_type: navara_layer::TerrainDataType::QuantizedMesh,
                    appearance: None,
                })),
            );
            app.link_layer_source("T", "q");
            run_frames(&mut app, 3);
            let scheme = |app: &crate::App| {
                app.app
                    .world()
                    .resource::<navara_globe::Globe>()
                    .tiling_scheme
                    .clone()
            };
            let before = scheme(&app);
            assert_ne!(before, default, "the terrain's scheme is adopted");
            if let Some(frames) = frames_after_reset {
                app.update_source("q", quantized_mesh_source());
                let desc = app.get_layer_description("T").unwrap();
                app.reset_layer("T", desc);
                run_frames(&mut app, frames);
            }
            app.delete_layer("T");
            run_frames(&mut app, 10);
            if scheme(&app) != default {
                wrong.push((frames_after_reset, scheme(&app)));
            }
        }
        assert!(
            wrong.is_empty(),
            "(frames between the reset and the delete, scheme left): {wrong:?}"
        );
    }

    #[test]
    fn layer_updates_run_after_the_feature_transfer() {
        let mut app = crate::App::new();
        let schedule = update_schedule(&mut app);
        assert_runs_before(schedule, FeatureTransferSet, VectorTileSet::Prepare);
        assert_runs_before(schedule, VectorTileSet::Prepare, UpdatePolygonSet);
    }

    #[test]
    fn polygon_updates_apply_before_the_tile_cache_passes() {
        let mut app = crate::App::new();
        let schedule = update_schedule(&mut app);
        assert_runs_before(schedule, UpdatePolygonSet, VectorTileSet::Process);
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

    /// What the frontend draws of each feature, as the feature events last
    /// carried it: its activation, unless it is drawn regardless of it (a
    /// draped feature, whose flips are never sent), and its color.
    type FrontendFeatures =
        std::collections::BTreeMap<bevy_ecs::entity::Entity, (Option<bool>, u32)>;

    fn feature_state(feature: &RenderableFeature) -> (Option<bool>, u32) {
        let active = (!feature.is_drawn_regardless_of_activation()).then(|| feature.is_active());
        match feature {
            RenderableFeature::Polygon { material, .. } => (active, material.color),
            RenderableFeature::Polyline { material, .. } => (active, material.color),
            _ => unreachable!(),
        }
    }

    /// Applies the frame's feature events to `frontend`, reading each
    /// feature as its event hands it over.
    fn receive(app: &mut crate::App, frontend: &mut FrontendFeatures) {
        let world = app.app.world();
        let events = world.resource::<navara_event_store::EventStore>();
        for e in events
            .renderable_feature_added
            .iter()
            .chain(&events.renderable_feature_changed)
        {
            frontend.insert(
                *e,
                feature_state(world.get::<RenderableFeature>(*e).unwrap()),
            );
        }
    }

    fn assert_in_step(
        app: &crate::App,
        frontend: &FrontendFeatures,
        features: &[bevy_ecs::entity::Entity],
        step: &str,
    ) {
        for e in features {
            let state = feature_state(app.app.world().get::<RenderableFeature>(*e).unwrap());
            assert_eq!(
                frontend.get(e),
                Some(&state),
                "{step}: the frontend lags {e:?}"
            );
        }
    }

    fn sleeps(app: &crate::App, e: bevy_ecs::entity::Entity) -> bool {
        app.app
            .world()
            .entity(e)
            .contains::<navara_feature_component::Dormant>()
    }

    /// A vector tile's features keep the frontend in step while the tile
    /// enters the retention pool, takes a layer update there, and comes back
    /// into view, though the feature systems and the event commit skip them
    /// while pooled. One feature is draped (its pooled tile may still back the
    /// drape), one is not.
    #[test]
    fn the_frontend_follows_the_features_of_a_pooled_tile() {
        follow_a_pooled_tile(LayerKind::Mvt);
    }

    /// The same for a tiled GeoJSON layer, whose update takes another path.
    #[test]
    fn the_frontend_follows_the_features_of_a_pooled_geojson_tile() {
        follow_a_pooled_tile(LayerKind::GeoJson);
    }

    enum LayerKind {
        Mvt,
        GeoJson,
    }

    fn follow_a_pooled_tile(kind: LayerKind) {
        use navara_feature_component::{
            batch::BatchedFeature, id::FeatureId, polygon::PolygonMarker, polyline::PolylineMarker,
        };
        use navara_layer::LayerId;
        use navara_material::PolylineMaterial;
        use navara_tile_component::{VectorTile, VectorTileQuadtree};
        use navara_vector_tile::{
            LayerResources, RenderedTile, TileCacheManager, VectorTileFeatureMarker,
        };

        const OLD: u32 = 0x0000ff;
        const NEW: u32 = 0x00ff00;
        let mut app = crate::App::new();
        app.update(0.);
        let world = app.app.world_mut();
        world
            .resource_mut::<navara_memory::MemoryLedger>()
            .budget_bytes = Some(u64::MAX);

        let mut qt = VectorTileQuadtree::new_with_linear_qt();
        qt.qt.initialize_zero(&|(x, y, z)| {
            VectorTile::new(navara_core::TileXYZ { x, y, z }, 0., 0.)
        });
        let handle = qt.qt.zero().unwrap().handle();
        let quadtree = world.spawn(qt).id();
        // A worker task that never lands: the features are built already.
        let task = world.spawn_empty().id();
        let mut feature_ids = vec![];
        let mut renderables = vec![];
        for draped_polygon in [true, false] {
            let batched = world
                .spawn((
                    LayerId("layer".to_string()),
                    BatchedFeature {
                        construct_polygon_feature: draped_polygon.then_some(task),
                        construct_polyline_feature: (!draped_polygon).then_some(task),
                        default_active: false,
                    },
                    VectorTileFeatureMarker,
                ))
                .id();
            let mut renderable = if draped_polygon {
                world.spawn((
                    PolygonMarker,
                    RenderableFeature::Polygon {
                        coordinates: navara_math::Vec3::ZERO,
                        crs: navara_core::CRS::Geocentric,
                        active: true,
                        material: PolygonMaterial {
                            color: OLD,
                            ..Default::default()
                        },
                        geometry: Default::default(),
                        outline_geometry: None,
                        transform: navara_math::Transform::default(),
                        feature_id: batched,
                        render_info: navara_feature_component::render::PolygonRenderInformation {
                            should_be_texturized: true,
                            is_rendered: true,
                            ..Default::default()
                        },
                        extent: None,
                        bounding_sphere: None,
                        feature_batch_id: 0,
                        batch_length: 0,
                    },
                ))
            } else {
                world.spawn((
                    PolylineMarker,
                    RenderableFeature::Polyline {
                        coordinates: navara_math::Vec3::ZERO,
                        crs: navara_core::CRS::Geocentric,
                        active: true,
                        material: PolylineMaterial {
                            color: OLD,
                            internal: Some(navara_material::PolylineInternalMaterial {
                                min_max_heights: vec![0., 0.],
                            }),
                            ..Default::default()
                        },
                        geometry: Default::default(),
                        transform: navara_math::Transform::default(),
                        feature_id: batched,
                        render_info: navara_feature_component::render::PolylineRenderInformation {
                            is_rendered: true,
                            ..Default::default()
                        },
                        extent: Default::default(),
                        feature_batch_id: 0,
                        batch_length: 0,
                    },
                ))
            };
            let renderable = renderable.insert(LayerId("layer".to_string())).id();
            world
                .entity_mut(batched)
                .insert(FeatureId(Some(renderable)));
            world
                .resource_mut::<LayerStore>()
                .add("layer".to_string(), renderable);
            feature_ids.push(batched);
            renderables.push(renderable);
        }
        let rendered_tile = world
            .spawn(RenderedTile {
                tile_handle: handle,
                feature_ids: Some(feature_ids.clone()),
            })
            .id();
        let mut tc = TileCacheManager::default();
        tc.rendered_tile_caches.insert(handle, rendered_tile);
        tc.active_handles.insert(handle);
        let tile_cache_manager = world.spawn(tc).id();
        let source = world.spawn_empty().id();
        world.spawn(LayerResources {
            layer_id: "layer".to_string(),
            source,
            quadtree,
            tile_cache_manager,
        });
        let mut frontend = FrontendFeatures::new();

        app.update(0.);
        receive(&mut app, &mut frontend);
        assert_in_step(&app, &frontend, &renderables, "drawn");

        // The traversal last reached the tile long ago: it enters the pool.
        {
            let world = app.app.world_mut();
            let mut tc = world
                .get_mut::<TileCacheManager>(tile_cache_manager)
                .unwrap();
            tc.last_rendered_frame = 100;
            tc.is_updated_in_this_frame = true;
        }
        app.update(0.);
        receive(&mut app, &mut frontend);
        assert_in_step(&app, &frontend, &renderables, "pooled");
        assert!(
            renderables
                .iter()
                .chain(&feature_ids)
                .all(|e| sleeps(&app, *e))
        );

        // A layer update while it is pooled: its drape may bake it.
        let world = app.app.world_mut();
        for appearance in [
            Appearance::Polygon(PolygonMaterial {
                color: NEW,
                ..Default::default()
            }),
            Appearance::Polyline(PolylineMaterial {
                color: NEW,
                ..Default::default()
            }),
        ] {
            let layer_id = "layer".to_string();
            match kind {
                LayerKind::Mvt => world.spawn(UpdateMvtLayerMarker {
                    layer_id,
                    appearance,
                }),
                LayerKind::GeoJson => world.spawn(navara_layer::UpdateGeoJsonLayerMarker {
                    layer_id,
                    appearance,
                }),
            };
        }
        app.update(0.);
        receive(&mut app, &mut frontend);
        assert!(renderables.iter().all(|e| {
            feature_state(app.app.world().get::<RenderableFeature>(*e).unwrap()).1 == NEW
        }));
        assert_in_step(&app, &frontend, &renderables, "updated while pooled");
        assert!(
            renderables
                .iter()
                .chain(&feature_ids)
                .all(|e| sleeps(&app, *e))
        );

        // The traversal reaches the tile again and draws it.
        {
            let world = app.app.world_mut();
            world
                .get_mut::<VectorTileQuadtree>(quadtree)
                .unwrap()
                .qt
                .get_mut(handle)
                .unwrap()
                .visited_at = 200;
            let mut tc = world
                .get_mut::<TileCacheManager>(tile_cache_manager)
                .unwrap();
            tc.last_rendered_frame = 200;
            tc.is_updated_in_this_frame = true;
            tc.visit(handle);
            for e in &renderables {
                world
                    .get_mut::<RenderableFeature>(*e)
                    .unwrap()
                    .activate(true);
            }
        }
        app.update(0.);
        receive(&mut app, &mut frontend);
        assert_in_step(&app, &frontend, &renderables, "in view again");
        assert!(
            !renderables
                .iter()
                .chain(&feature_ids)
                .any(|e| sleeps(&app, *e))
        );
    }

    fn mvt_layer(layer_id: &str, appearance: Appearance) -> navara_layer::LayerDescription {
        navara_layer::LayerDescription::Mvt(navara_layer::MvtLayer {
            layer_id: layer_id.to_owned(),
            source_id: Some("s".to_owned()),
            source_layers: None,
            appearances: vec![appearance],
            crs: None,
        })
    }

    /// An app with layer "first" on a vector source, whose root tile is built.
    /// Returns it with the source's `TileCacheManager`.
    fn app_with_a_built_vector_tile(first: Appearance) -> (crate::App, bevy_ecs::entity::Entity) {
        use navara_vector_tile::{RenderedTile, TileCacheManager, VectorTileSourceResources};

        let mut app = crate::App::new();
        app.resize(1280., 720., 1.);
        app.add_source(
            "s",
            navara_source::Source::VectorTile(navara_source::VectorTileSource {
                source_id: "s".to_owned(),
                url: "https://example.com/{z}/{x}/{y}.pbf".to_owned(),
                min_zoom: 0,
                max_zoom: 14,
                overscaled_max_zoom: 14,
                max_sse: 2.,
                dynamic_sse_scale: None,
                crs: None,
            }),
        );
        app.add_layer("first", mvt_layer("first", first));
        app.link_layer_source("first", "s");
        app.update(0.);
        let world = app.app.world_mut();
        let (quadtree, tc) = world
            .query::<&VectorTileSourceResources>()
            .single(world)
            .map(|r| (r.quadtree, r.tile_cache_manager))
            .unwrap();
        let mut qt = world
            .get_mut::<navara_tile_component::VectorTileQuadtree>(quadtree)
            .unwrap();
        qt.qt.initialize_zero(&|(x, y, z)| {
            navara_tile_component::VectorTile::new(navara_core::TileXYZ { x, y, z }, 0., 0.)
        });
        let handle = qt.qt.zero().unwrap().handle();
        let tile = world
            .spawn(RenderedTile {
                tile_handle: handle,
                feature_ids: Some(vec![]),
            })
            .id();
        world
            .get_mut::<TileCacheManager>(tc)
            .unwrap()
            .rendered_tile_caches
            .insert(handle, tile);
        (app, tc)
    }

    /// A layer added to a vector source in use is asked for on the tiles
    /// already built, in the frame the layer joins.
    #[test]
    fn it_should_ask_for_a_layer_that_joins_a_vector_source_on_its_built_tiles() {
        let polygon = || Appearance::Polygon(PolygonMaterial::default());
        let (mut app, tc) = app_with_a_built_vector_tile(polygon());
        app.add_layer("added", mvt_layer("added", polygon()));
        app.link_layer_source("added", "s");
        app.update(0.);

        let world = app.app.world_mut();
        let requesters = world.query_filtered::<bevy_ecs::entity::Entity, bevy_ecs::query::With<
            navara_vector_tile::data_requester::VectorTileDataRequesterMarker,
        >>();
        let tc = world
            .get::<navara_vector_tile::TileCacheManager>(tc)
            .unwrap();
        let handle = tc.rendered_tile_caches.keys().next().unwrap();
        let [supplement] = tc.supplements.of(handle) else {
            panic!("one supplement");
        };
        assert_eq!(supplement.layer_ids, ["added"]);
        assert!(
            requesters
                .iter_manual(world)
                .any(|e| tc.supplements.is_requested_by(handle, e))
        );
    }
}
