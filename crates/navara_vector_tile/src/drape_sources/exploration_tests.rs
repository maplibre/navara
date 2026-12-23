//! The drape hand-over resolves again only the shown terrain tiles whose resolve can have
//! changed, and keeps the last resolve of the others
//! ([`VectorDrapeSources::resolves`](super::VectorDrapeSources),
//! [`TileCacheManager::drape_changes`]). The exploration below checks that this hands over
//! exactly what resolving every shown terrain tile hands over, after every step, over any
//! order of camera moves, fetch answers, the frontend building tiles with draped features or
//! without and reporting them rendered, tiles pooled, destroyed and evicted, terrain meshes
//! added, removed, replaced, deactivated or changed, and draped layers added, removed or
//! reordered.
//!
//! Real systems: `supplement_source_tiles`, `advance_supplements`, `update_tiles`,
//! `clear_caches`, `enforce_memory_budget` and `hand_over_vector_drape_sources`, over two clamp-to-ground sources, the first with two
//! layers and fetched down to z2 with z3 overscaled, the second fetched down to z3. The
//! reference is [`full_hand_over`]: it runs when the hand-over runs, resolves every shown
//! terrain tile, and hands over into a resource of its own, after the real one in the same
//! frame. Mocked edges:
//! - the sources: a request is answered (`Deliver`, `Load`, `LoadDeep`) or fails for good
//!   (`Fail`) (`keep_drawn_descendants_tests::MockSource`);
//! - the frontend: it builds the feature of a rendered tile, or of a layer added to one
//!   (its supplement), draped or not, and reports it rendered; the features a tile has of
//!   a removed layer stay;
//! - the terrain: meshes come and go over a fixed terrain quadtree, WebMercator (z0 to z2)
//!   or Geographic (z0 to z2), with no traversal of its own;
//! - the memory budget: none (unvisited tiles are destroyed), or unbounded with `Evict`
//!   dropping it to nothing for a frame (tiles are pooled, then evicted).
//!
//! Invariant after every step:
//! - `sameAsResolvingEveryTile`: the sources handed over per terrain tile equal the
//!   reference's, and so do the terrain tiles `vector_drape_changed` lists in each frame, in
//!   their order.
//!
//! The exploration also fails when fewer than [`MIN_CASES`] cases reach one of the
//! [`Reach`] states, where the invariant would hold without the kept resolves being used.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test -p
//! navara_vector_tile drape_hand_over_exploration`.
//!
//! # Faults seen caught
//!
//! Each planted by hand on the engine and run at the PR seed.
//!
//! | Fault | Caught by |
//! | --- | --- |
//! | `destroy_rendered_tile` records no change for the node it removes | `sameAsResolvingEveryTile` |
//! | `remove_unvisited_tile` records no change for the node it removes | `sameAsResolvingEveryTile` |
//! | `take_drape_sources_changed` records no change for a drape source a traversal changed | `sameAsResolvingEveryTile` |
//! | No source records changes (`DrapeChanges::recording` never set) | `sameAsResolvingEveryTile` |
//! | A change under a walk root does not reach it (`ChangedTiles::above` unread) | `sameAsResolvingEveryTile`; `it_should_reach_only_the_walks_over_a_changed_tile` |
//! | A change above a walk root does not reach it | `sameAsResolvingEveryTile`; `it_should_reach_only_the_walks_over_a_changed_tile` |
//! | Other draped layers, or another order, keep the resolves | `sameAsResolvingEveryTile` |
//! | Changes that overflowed a source keep the resolves | `sameAsResolvingEveryTile` |
//! | A terrain tile keeps its resolve while its mesh is inactive | `sameAsResolvingEveryTile` |
//! | Whether a source tile has a draped feature remembered per tile for every source | `sameAsResolvingEveryTile` |
//! | `VectorDrapeSources::hand_over` compares only how many sources a tile has | not this exploration (the reference hands over through it too): `it_should_hand_switches_over_within_the_budget_oldest_first`, `it_should_hand_a_switch_away_from_a_released_source_over_at_once` |
//! | No change recorded for the nodes a traversal creates (`traversable_children_noting_created`) | not this exploration: `it_should_resolve_a_terrain_tile_again_when_its_walk_root_is_created_again` |
//!
//! Not caught: no change recorded for the root `update_tiles` creates again. The traversal
//! visits the root on every pass, so its node is removed only with its rendered tile, by
//! `supplement_source_tiles` when the root is pooled: the traversal that creates it again
//! records its drape source as changed.

use std::collections::{BTreeMap, BTreeSet};

use bevy_app::{App, PreUpdate, Update};
use bevy_ecs::prelude::*;
use navara_core::{Aabb, TileXYZ, TilingScheme};
use navara_data_requester::{DataRequester, DataRequesterStatus};
use navara_event_store::EventStore;
use navara_feature_component::{
    batch::BatchTable,
    id::FeatureId,
    render::{PolygonRenderInformation, RenderableFeature},
};
use navara_globe::Globe;
use navara_layer::{LayerDescStore, LayerDescription, LayerStore};
use navara_memory::{MemoryLedger, TileCost, reset_pending_evicted_gpu_bytes};
use navara_mesh::Mesh;
use navara_tile_component::{
    TerrainTile, TerrainTileQuadtree, TileHandle, TileMeshMarker, VectorTileQuadtree,
};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestCaseError, TestRunner};

use super::{
    DRAPE_SOURCE_SWITCHES_PER_FRAME, RenderedTileFeatures, VectorDrapeSources,
    hand_over_vector_drape_sources,
};
use crate::source_cache::{SourceId, TraversalConfig};
use crate::tile::supplement::{advance_supplements, supplement_source_tiles};
use crate::tile::system::keep_drawn_descendants_tests::{
    MockSource, Scene, look_with_fov, setup, traversal_config,
};
use crate::tile::system::{clear_caches, enforce_memory_budget, update_tiles};
use crate::{
    AddedSourceLayers, LayerResources, RenderedTile, ResolvedVectorTileState, TileCacheManager,
    TileSource, VectorResolveRevision, VectorTileFeatureMarker, VectorTileSourceResources,
    resolve_vector_tile_states,
};

/// The draped layers: its id and its source (0 or 1).
const LAYERS: [(&str, usize); 3] = [("a", 0), ("b", 0), ("c", 1)];
/// The layer orders [`Action::Reorder`] picks from.
const ORDERS: [[usize; 3]; 6] = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
];
/// The deepest terrain tiles.
const TERRAIN_MAX_ZOOM: usize = 2;

#[derive(Clone, Copy, Debug)]
enum Action {
    /// The camera moves above the equator at `lng * 22.5°`, through a 20° or 90° wide view.
    Look { lng: u8, narrow: bool },
    /// The globe's max SSE becomes the n-th of the SSEs the tiles had after the first pass,
    /// 0 or the largest float.
    SetMaxSse(u8),
    /// The n-th outstanding request of the source is answered.
    Deliver { source: u8, n: u8 },
    /// The frontend builds the n-th rendered tile of the source without features, with
    /// one polygon, draped or not.
    Construct { source: u8, n: u8, draped: bool },
    /// The frontend reports the n-th unreported feature of the source rendered.
    Report { source: u8, n: u8 },
    /// A frame with a traversal of every source.
    Traverse,
    /// A frame where nothing asks for a traversal.
    Frame,
    /// The n-th supplement of the source, the feature of a layer added to a built tile,
    /// takes its next step: its data arrives, it is built, draped or not, or it is reported
    /// rendered.
    Supplement { source: u8, n: u8, draped: bool },
    /// Frames answering every request, building every rendered tile (draped, but one in
    /// three) and reporting every feature: the view gets drawn.
    Load,
    /// Like [`Action::Load`], but only the requests at the deepest zoom asked are answered:
    /// finer tiles get drawn while the tiles above them keep loading.
    LoadDeep,
    /// The n-th outstanding request of the source fails, for good.
    Fail { source: u8, n: u8 },
    /// The camera turns away by `90° + steps * 22.5°` for a pass, and back for another.
    Glance(u8),
    /// The camera turns away by `90° + steps * 22.5°` for three passes, so the tiles it
    /// leaves are pooled or destroyed and the nodes only requested removed, then the globe
    /// takes the n-th max SSE of [`Action::SetMaxSse`] and the camera turns back for a pass.
    AwayAndBack { steps: u8, max_sse: u8 },
    /// The budget drops to nothing for a frame, under a budget: the pooled tiles past their
    /// grace are evicted.
    Evict,
    /// The terrain mesh of the slot is spawned, or despawned.
    Mesh(u8),
    /// The slot's mesh is deactivated, or activated.
    Activate(u8),
    /// The slot's mesh changes (its `Mesh` is written).
    Touch(u8),
    /// The slot's mesh is replaced with a new one in the same frame.
    Respawn(u8),
    /// The slot's mesh is deactivated for an [`Action::LoadDeep`], then activated for a frame.
    Blink(u8),
    /// The draped layer is added, or removed.
    Layer(u8),
    /// The draped layers take the n-th order of [`ORDERS`].
    Reorder(u8),
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        2 => (0..16u8, any::<bool>()).prop_map(|(lng, narrow)| Action::Look { lng, narrow }),
        2 => any::<u8>().prop_map(Action::SetMaxSse),
        3 => (0..2u8, any::<u8>()).prop_map(|(source, n)| Action::Deliver { source, n }),
        3 => (0..2u8, any::<u8>(), any::<bool>())
            .prop_map(|(source, n, draped)| Action::Construct { source, n, draped }),
        3 => (0..2u8, any::<u8>()).prop_map(|(source, n)| Action::Report { source, n }),
        3 => (0..2u8, any::<u8>(), any::<bool>())
            .prop_map(|(source, n, draped)| Action::Supplement { source, n, draped }),
        4 => Just(Action::Traverse),
        2 => Just(Action::Frame),
        1 => Just(Action::Load),
        2 => Just(Action::LoadDeep),
        1 => (0..2u8, any::<u8>()).prop_map(|(source, n)| Action::Fail { source, n }),
        2 => (0..4u8).prop_map(Action::Glance),
        2 => (0..4u8, any::<u8>())
            .prop_map(|(steps, max_sse)| Action::AwayAndBack { steps, max_sse }),
        1 => Just(Action::Evict),
        2 => any::<u8>().prop_map(Action::Mesh),
        2 => any::<u8>().prop_map(Action::Activate),
        1 => any::<u8>().prop_map(Action::Touch),
        1 => any::<u8>().prop_map(Action::Respawn),
        1 => any::<u8>().prop_map(Action::Blink),
        1 => (0..LAYERS.len() as u8).prop_map(Action::Layer),
        1 => (0..ORDERS.len() as u8).prop_map(Action::Reorder),
    ]
}

#[derive(Clone, Debug)]
struct Case {
    /// Geographic terrain, or WebMercator.
    geographic: bool,
    /// A budget, so tiles leaving the view are pooled; without one they are destroyed.
    pool: bool,
    /// The layers there at the start, one bit per [`LAYERS`] entry.
    layers: u8,
    /// The view is loaded ([`Action::Load`]) before the actions.
    warm: bool,
    actions: Vec<Action>,
}

fn case() -> impl Strategy<Value = Case> {
    (
        any::<bool>(),
        any::<bool>(),
        0..8u8,
        any::<bool>(),
        proptest::collection::vec(action(), 0..32),
    )
        .prop_map(|(geographic, pool, layers, warm, actions)| Case {
            geographic,
            pool,
            layers,
            warm,
            actions,
        })
}

/// What the reference hands over.
#[derive(Resource, Default)]
struct Full(VectorDrapeSources);

/// The terrain tiles the reference lists as changed this frame.
#[derive(Resource, Default)]
struct FullChanged(Vec<TileHandle>);

/// [`hand_over_vector_drape_sources`] resolving every shown terrain tile whenever it runs,
/// handing over into [`Full`] and [`FullChanged`].
#[allow(clippy::too_many_arguments)]
fn full_hand_over(
    mut full: ResMut<Full>,
    mut changed: ResMut<FullChanged>,
    revision: Res<VectorResolveRevision>,
    layer_order: Option<Res<LayerDescStore>>,
    terrain: Res<TerrainTileQuadtree>,
    layers: Query<&LayerResources>,
    sources: Query<&VectorTileSourceResources>,
    qts: Query<&VectorTileQuadtree>,
    tcs: Query<&TileCacheManager>,
    tile_features: RenderedTileFeatures,
    mut destroyed_tiles: RemovedComponents<RenderedTile>,
    meshes: Query<(&TileMeshMarker, &Mesh), Without<navara_component::Deleted>>,
    added_meshes: Query<&TileMeshMarker, Added<TileMeshMarker>>,
    changed_meshes: Query<(), (With<TileMeshMarker>, Changed<Mesh>)>,
) {
    let drape_sources = &mut full.0;
    let layers_reordered = layer_order.as_ref().is_some_and(|s| s.is_changed());
    let tiles_destroyed = !destroyed_tiles.is_empty();
    destroyed_tiles.clear();
    if !revision.is_changed()
        && !layers_reordered
        && !tiles_destroyed
        && drape_sources.waiting.is_empty()
        && added_meshes.is_empty()
        && changed_meshes.is_empty()
    {
        return;
    }
    for marker in &added_meshes {
        drape_sources.forget(marker.handle);
    }

    let mut draped = Vec::new();
    for layer in &layers {
        let Ok(source) = sources.get(layer.source) else {
            continue;
        };
        if !source.source_id.traversal_config().has_clamp_to_ground {
            continue;
        }
        let (Ok(qt), Ok(tc)) = (qts.get(layer.quadtree), tcs.get(layer.tile_cache_manager)) else {
            continue;
        };
        let order = layer_order
            .as_ref()
            .and_then(|s| s.get_order(&layer.layer_id).copied())
            .unwrap_or(usize::MAX);
        draped.push((order, layer.layer_id.clone(), qt, tc));
    }
    draped.sort_by_key(|(order, ..)| *order);
    let mut quadtrees = Vec::with_capacity(draped.len());
    let mut caches = rustc_hash::FxHashMap::default();
    for (_, layer_id, qt, tc) in &draped {
        quadtrees.push((layer_id.clone(), *qt));
        caches.insert(layer_id.as_str(), *tc);
    }

    let mut drapes = rustc_hash::FxHashMap::default();
    let mut alive = rustc_hash::FxHashSet::default();
    let mut resolved = Vec::new();
    for (marker, mesh) in &meshes {
        alive.insert(marker.handle);
        if !mesh.active {
            continue;
        }
        let Some(tile) = terrain.qt.get(marker.handle) else {
            continue;
        };
        let mut states =
            resolve_vector_tile_states(tile.extent, tile.tiling_scheme.is_geographic(), &quadtrees);
        states.retain(|s| {
            *drapes
                .entry((s.layer_id.clone(), s.tile_handle))
                .or_insert_with(|| {
                    caches
                        .get(s.layer_id.as_str())
                        .is_some_and(|tc| tile_features.has_draped_feature(tc, s.tile_handle))
                })
        });
        resolved.push((marker.handle, states));
    }
    drape_sources.handed.retain(|t, _| alive.contains(t));

    let held = |s: &ResolvedVectorTileState| {
        caches
            .get(s.layer_id.as_str())
            .is_some_and(|tc| tc.rendered_tile_caches.contains_key(&s.tile_handle))
    };
    drape_sources.hand_over(
        resolved,
        held,
        DRAPE_SOURCE_SWITCHES_PER_FRAME,
        &mut changed.0,
    );
}

/// States worth reaching, counted per case.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Reach {
    /// A terrain tile kept its resolve in a hand-over over changed quadtree tiles that its
    /// walk does not read.
    KeptOverChange,
    /// A terrain tile was resolved again for a changed quadtree tile its walk reads.
    ResolvedForChange,
    /// A switch waited for a later frame.
    Waited,
    /// A resolve found a source tile without a draped feature, which is not handed over.
    SourceWithoutDrapedFeature,
    /// A rendered tile of a draped source was destroyed or evicted.
    RenderedTileDestroyed,
    /// A requested tile that was never drawn lost its node.
    RequestedNodeRemoved,
    /// A source recorded more changes than it keeps between two hand-overs.
    Overflowed,
    /// The draped feature of an added layer joined a tile that had none.
    FirstDrapedFeatureJoined,
}

const SOURCES: usize = 2;

struct Explorer {
    app: App,
    scene: Scene,
    /// The quadtree, cache manager and source entities of each source.
    sources: [(Entity, Entity, Entity); SOURCES],
    /// The terrain tiles a mesh can be spawned for.
    slots: Vec<TileHandle>,
    meshes: Vec<Option<Entity>>,
    layers: [Option<Entity>; LAYERS.len()],
    max_sse_choices: Vec<f32>,
    camera: f64,
    pool: bool,
}

/// A clamp-to-ground config fetched down to `max_zoom`, overscaled down to z3.
fn draped_config(max_zoom: usize) -> TraversalConfig {
    TraversalConfig {
        has_clamp_to_ground: true,
        max_zoom,
        overscaled_max_zoom: 3,
        max_sse_bits: 0f32.to_bits(),
        ..Default::default()
    }
}

/// The outstanding requests at the deepest zoom among them.
fn deepest(outstanding: &[(usize, usize, usize)]) -> Vec<(usize, usize, usize)> {
    let z = outstanding.iter().map(|c| c.2).max();
    outstanding
        .iter()
        .copied()
        .filter(|c| Some(c.2) == z)
        .collect()
}

fn new_mesh(handle: TileHandle) -> (TileMeshMarker, Mesh) {
    (
        TileMeshMarker {
            handle,
            ready_parent_tile_handle: None,
        },
        Mesh {
            fill_quadrants: 0,
            vertices: 0,
            uvs: 0,
            indices: 0,
            active: true,
            render_order: 0,
            aabb: Aabb::default(),
            normals: None,
            skirt_vertices: None,
            skirt_uvs: None,
            skirt_indices: None,
            skirt_normals: None,
            heights: None,
            skirt_heights: None,
            min_height: 0.,
            max_height: 0.,
            watermask: None,
        },
    )
}

fn polygon(draped: bool) -> RenderableFeature {
    RenderableFeature::Polygon {
        coordinates: Default::default(),
        crs: Default::default(),
        active: false,
        material: Default::default(),
        geometry: Default::default(),
        outline_geometry: None,
        transform: Default::default(),
        feature_id: Entity::PLACEHOLDER,
        render_info: PolygonRenderInformation {
            should_be_texturized: draped,
            ..Default::default()
        },
        extent: None,
        bounding_sphere: None,
        feature_batch_id: 0,
        batch_length: 0,
    }
}

impl Explorer {
    fn new(case: &Case) -> Self {
        let (mut app, scene) = setup();
        *traversal_config(&mut app, &scene) = draped_config(2);
        let second = {
            let world = app.world_mut();
            let quadtree = world.spawn(VectorTileQuadtree::new_with_linear_qt()).id();
            let tc = world.spawn(TileCacheManager::default()).id();
            let source = world
                .spawn((
                    VectorTileSourceResources::new(
                        SourceId::new("second".to_string(), draped_config(3)),
                        quadtree,
                        tc,
                        vec![],
                    ),
                    TileSource(Box::new(MockSource::default())),
                ))
                .id();
            (quadtree, tc, source)
        };
        let sources = [
            (scene.quadtree, scene.tile_cache_manager, scene.source),
            second,
        ];
        app.init_resource::<LayerStore>();
        app.init_resource::<BatchTable>();
        app.init_resource::<EventStore>();
        app.init_resource::<VectorDrapeSources>();
        app.init_resource::<Full>();
        app.init_resource::<FullChanged>();
        app.insert_resource(MemoryLedger {
            budget_bytes: case.pool.then_some(u64::MAX),
            ..Default::default()
        });
        let mut orders = LayerDescStore::new();
        for (i, (id, _)) in LAYERS.iter().enumerate() {
            orders.add_with_order(
                id.to_string(),
                LayerDescription::Tiles(Box::default()),
                Some(i),
            );
        }
        app.insert_resource(orders);
        app.add_systems(PreUpdate, reset_pending_evicted_gpu_bytes);
        app.add_systems(
            Update,
            (supplement_source_tiles, advance_supplements)
                .chain()
                .before(update_tiles),
        );
        app.add_systems(
            Update,
            (
                clear_caches,
                enforce_memory_budget,
                hand_over_vector_drape_sources,
                full_hand_over,
            )
                .chain()
                .after(update_tiles),
        );

        let scheme = if case.geographic {
            TilingScheme::Geographic { tms: false }
        } else {
            TilingScheme::WebMercator { tms: false }
        };
        let mut slots = Vec::new();
        {
            let mut terrain = app.world_mut().resource_mut::<TerrainTileQuadtree>();
            for z in 0..=TERRAIN_MAX_ZOOM {
                let (columns, rows) = if case.geographic {
                    (2 << z, 1 << z)
                } else {
                    (1 << z, 1 << z)
                };
                for y in 0..rows {
                    for x in 0..columns {
                        let handle = terrain
                            .qt
                            .initialize_leaf((x, y, z), &|(x, y, z)| {
                                TerrainTile::new_with_scheme(
                                    TileXYZ { x, y, z },
                                    0.,
                                    0.,
                                    scheme.clone(),
                                )
                            })
                            .unwrap();
                        slots.push(handle);
                    }
                }
            }
        }
        let meshes = slots
            .iter()
            .map(|&handle| Some(app.world_mut().spawn(new_mesh(handle)).id()))
            .collect();

        let mut explorer = Self {
            app,
            scene,
            sources,
            slots,
            meshes,
            layers: [None; LAYERS.len()],
            max_sse_choices: vec![],
            camera: 0.,
            pool: case.pool,
        };
        for source in 0..SOURCES {
            explorer.mock(source).loaded = Some(Default::default());
        }
        for i in 0..LAYERS.len() {
            if case.layers & (1 << i) != 0 {
                explorer.toggle_layer(i);
            }
        }
        explorer.look(0., false);
        explorer.app.world_mut().resource_mut::<Globe>().max_sse = 0.;
        explorer.traverse();
        let mut sse: Vec<f32> = vec![0., f32::MAX];
        for source in 0..SOURCES {
            let qt = explorer
                .app
                .world()
                .get::<VectorTileQuadtree>(explorer.sources[source].0)
                .unwrap();
            for z in 0..=2 {
                for y in 0..1 << z {
                    for x in 0..1 << z {
                        if let Some(tile) =
                            qt.qt.leaf((x, y, z)).and_then(|l| qt.qt.get(l.handle()))
                            && tile.sse.is_finite()
                        {
                            sse.push(tile.sse as f32);
                        }
                    }
                }
            }
        }
        explorer.max_sse_choices = sse;
        explorer
    }

    fn mock(&mut self, source: usize) -> &mut MockSource {
        self.app
            .world_mut()
            .get_mut::<TileSource>(self.sources[source].2)
            .unwrap()
            .into_inner()
            .0
            .as_any_mut()
            .downcast_mut::<MockSource>()
            .unwrap()
    }

    fn look(&mut self, lng: f64, narrow: bool) {
        self.camera = lng;
        look_with_fov(
            &mut self.app,
            &self.scene,
            lng,
            if narrow { 20. } else { 90. },
        );
    }

    fn toggle_layer(&mut self, i: usize) {
        match self.layers[i].take() {
            Some(e) => self.app.world_mut().entity_mut(e).despawn(),
            None => {
                let (id, source) = LAYERS[i];
                let (quadtree, tile_cache_manager, source) = self.sources[source];
                self.layers[i] = Some(
                    self.app
                        .world_mut()
                        .spawn(LayerResources {
                            layer_id: id.to_string(),
                            source,
                            quadtree,
                            tile_cache_manager,
                        })
                        .id(),
                );
                self.app
                    .world_mut()
                    .entity_mut(source)
                    .insert(AddedSourceLayers {
                        layer_ids: vec![id.to_string()],
                    });
            }
        }
    }

    /// The entities holding the features of the layers added to the source's tiles, with
    /// their requester.
    fn supplements(&self, source: usize) -> Vec<(Entity, Option<Entity>)> {
        let world = self.app.world();
        let (quadtree, tc, _) = self.sources[source];
        let qt = world.get::<VectorTileQuadtree>(quadtree).unwrap();
        let tc = world.get::<TileCacheManager>(tc).unwrap();
        let mut supplements: Vec<_> = tc
            .rendered_tile_caches
            .keys()
            .flat_map(|h| {
                let c = qt.qt.get(*h).unwrap().coords;
                tc.supplements
                    .of(h)
                    .iter()
                    .map(move |s| ((c.z, c.y, c.x), s.entity, s.requester()))
            })
            .collect();
        supplements.sort();
        supplements.into_iter().map(|(_, e, r)| (e, r)).collect()
    }

    /// The next step of a supplement the frontend answers, if it waits for one.
    fn step_supplement(&mut self, source: usize, held: Entity, requester: Entity, draped: bool) {
        let mut data = self
            .app
            .world_mut()
            .get_mut::<DataRequester>(requester)
            .unwrap();
        if data.is_pending() {
            data.status = DataRequesterStatus::Success;
        } else if self.mock(source).builds.remove(&held).is_some() {
            self.construct(held, draped);
        } else if let Some(ids) = &self
            .app
            .world()
            .get::<RenderedTile>(held)
            .unwrap()
            .feature_ids
        {
            let renderable = self.app.world().get::<FeatureId>(ids[0]).unwrap().0;
            self.report(renderable.unwrap());
        }
    }

    /// The rendered tiles of the source, by coordinates.
    fn rendered_tiles(&self, source: usize) -> Vec<(TileXYZ, Entity)> {
        let world = self.app.world();
        let (quadtree, tc, _) = self.sources[source];
        let qt = world.get::<VectorTileQuadtree>(quadtree).unwrap();
        let tc = world.get::<TileCacheManager>(tc).unwrap();
        let mut tiles: Vec<(TileXYZ, Entity)> = tc
            .rendered_tile_caches
            .iter()
            .map(|(h, e)| (qt.qt.get(*h).unwrap().coords, *e))
            .collect();
        tiles.sort_by_key(|(c, _)| (c.z, c.y, c.x));
        tiles
    }

    fn unbuilt(&self, source: usize) -> Vec<(TileXYZ, Entity)> {
        let world = self.app.world();
        self.rendered_tiles(source)
            .into_iter()
            .filter(|(_, e)| world.get::<RenderedTile>(*e).unwrap().feature_ids.is_none())
            .collect()
    }

    fn unreported(&self, source: usize) -> Vec<Entity> {
        let world = self.app.world();
        self.rendered_tiles(source)
            .into_iter()
            .flat_map(|(_, e)| {
                world
                    .get::<RenderedTile>(e)
                    .unwrap()
                    .feature_ids
                    .clone()
                    .unwrap_or_default()
            })
            .map(|f| world.get::<FeatureId>(f).unwrap().0.unwrap())
            .filter(|r| !world.get::<RenderableFeature>(*r).unwrap().is_rendered())
            .collect()
    }

    fn outstanding(&mut self, source: usize) -> Vec<(usize, usize, usize)> {
        let mock = self.mock(source);
        let loaded = mock.loaded.as_ref().unwrap();
        let requested: BTreeSet<(usize, usize, usize)> =
            mock.requests.iter().map(|(c, _)| *c).collect();
        requested
            .into_iter()
            .filter(|c| {
                !loaded.contains(c) && !mock.failed.contains(c) && !mock.cancelled.contains(c)
            })
            .collect()
    }

    fn construct(&mut self, tile: Entity, draped: bool) {
        let world = self.app.world_mut();
        world
            .entity_mut(tile)
            .insert(TileCost { cpu: 0, gpu_est: 1 });
        let renderable = world.spawn(polygon(draped)).id();
        let feature = world
            .spawn((FeatureId(Some(renderable)), VectorTileFeatureMarker))
            .id();
        world.get_mut::<RenderedTile>(tile).unwrap().feature_ids = Some(vec![feature]);
    }

    fn report(&mut self, renderable: Entity) {
        let mut feature = self
            .app
            .world_mut()
            .get_mut::<RenderableFeature>(renderable)
            .unwrap();
        if let RenderableFeature::Polygon { render_info, .. } = &mut *feature {
            render_info.is_rendered = true;
        }
    }

    /// A frame, after which both hand-overs' change lists are taken.
    fn frame(&mut self) -> (Vec<TileHandle>, Vec<TileHandle>) {
        self.app.update();
        let world = self.app.world_mut();
        let changed = std::mem::take(&mut world.resource_mut::<EventStore>().vector_drape_changed);
        let full = std::mem::take(&mut world.resource_mut::<FullChanged>().0);
        (changed, full)
    }

    /// Rounds answering the requests `deliver` keeps, then building and reporting every
    /// rendered tile, and a last pass.
    fn load(
        &mut self,
        deliver: impl Fn(&[(usize, usize, usize)]) -> Vec<(usize, usize, usize)>,
    ) -> Vec<(Vec<TileHandle>, Vec<TileHandle>)> {
        let mut frames = vec![];
        for _ in 0..4 {
            for source in 0..SOURCES {
                for c in deliver(&self.outstanding(source)) {
                    self.mock(source).loaded.as_mut().unwrap().insert(c);
                }
            }
            frames.push(self.traverse());
            for source in 0..SOURCES {
                for (c, tile) in self.unbuilt(source) {
                    self.construct(tile, (c.x + c.y + c.z) % 3 != 0);
                }
                for r in self.unreported(source) {
                    self.report(r);
                }
                for (held, requester) in self.supplements(source) {
                    if let Some(requester) = requester {
                        self.step_supplement(source, held, requester, true);
                    }
                }
            }
        }
        frames.push(self.traverse());
        frames
    }

    fn traverse(&mut self) -> (Vec<TileHandle>, Vec<TileHandle>) {
        for source in 0..SOURCES {
            self.app
                .world_mut()
                .get_mut::<TileCacheManager>(self.sources[source].1)
                .unwrap()
                .needs_update = true;
        }
        self.frame()
    }

    fn mesh_slot(&self, n: u8) -> usize {
        n as usize % self.slots.len()
    }

    /// Applies the action and returns the change lists of its frames, the real hand-over's
    /// and the reference's.
    fn apply(&mut self, action: Action) -> Vec<(Vec<TileHandle>, Vec<TileHandle>)> {
        let mut frames = vec![];
        match action {
            Action::Look { lng, narrow } => self.look(lng as f64 * 22.5, narrow),
            Action::SetMaxSse(n) => {
                let sse = self.max_sse_choices[n as usize % self.max_sse_choices.len()];
                self.app.world_mut().resource_mut::<Globe>().max_sse = sse;
            }
            Action::Deliver { source, n } => {
                let source = source as usize;
                let outstanding = self.outstanding(source);
                if !outstanding.is_empty() {
                    let c = outstanding[n as usize % outstanding.len()];
                    self.mock(source).loaded.as_mut().unwrap().insert(c);
                }
            }
            Action::Construct { source, n, draped } => {
                let unbuilt = self.unbuilt(source as usize);
                if !unbuilt.is_empty() {
                    let tile = unbuilt[n as usize % unbuilt.len()].1;
                    self.construct(tile, draped);
                }
            }
            Action::Report { source, n } => {
                let unreported = self.unreported(source as usize);
                if !unreported.is_empty() {
                    self.report(unreported[n as usize % unreported.len()]);
                }
            }
            Action::Supplement { source, n, draped } => {
                let source = source as usize;
                let supplements: Vec<_> = self
                    .supplements(source)
                    .into_iter()
                    .filter_map(|(held, requester)| Some((held, requester?)))
                    .collect();
                if !supplements.is_empty() {
                    let (held, requester) = supplements[n as usize % supplements.len()];
                    self.step_supplement(source, held, requester, draped);
                }
            }
            Action::Traverse => frames.push(self.traverse()),
            Action::Frame => frames.push(self.frame()),
            Action::Load => frames = self.load(|outstanding| outstanding.to_vec()),
            Action::LoadDeep => frames = self.load(deepest),
            Action::Fail { source, n } => {
                let source = source as usize;
                let outstanding = self.outstanding(source);
                if !outstanding.is_empty() {
                    let c = outstanding[n as usize % outstanding.len()];
                    self.mock(source).failed.insert(c);
                }
            }
            Action::Glance(steps) => {
                let back = self.camera;
                look_with_fov(
                    &mut self.app,
                    &self.scene,
                    back + 90. + steps as f64 * 22.5,
                    90.,
                );
                frames.push(self.traverse());
                self.look(back, false);
                frames.push(self.traverse());
            }
            Action::AwayAndBack { steps, max_sse } => {
                let back = self.camera;
                look_with_fov(
                    &mut self.app,
                    &self.scene,
                    back + 90. + steps as f64 * 22.5,
                    90.,
                );
                for _ in 0..3 {
                    frames.push(self.traverse());
                }
                let sse = self.max_sse_choices[max_sse as usize % self.max_sse_choices.len()];
                self.app.world_mut().resource_mut::<Globe>().max_sse = sse;
                self.look(back, false);
                frames.push(self.traverse());
            }
            Action::Evict => {
                if self.pool {
                    self.app
                        .world_mut()
                        .resource_mut::<MemoryLedger>()
                        .budget_bytes = Some(0);
                    frames.push(self.frame());
                    self.app
                        .world_mut()
                        .resource_mut::<MemoryLedger>()
                        .budget_bytes = Some(u64::MAX);
                } else {
                    frames.push(self.frame());
                }
            }
            Action::Mesh(n) => {
                let slot = self.mesh_slot(n);
                match self.meshes[slot].take() {
                    Some(e) => self.app.world_mut().entity_mut(e).despawn(),
                    None => {
                        let mesh = new_mesh(self.slots[slot]);
                        self.meshes[slot] = Some(self.app.world_mut().spawn(mesh).id());
                    }
                }
            }
            Action::Activate(n) => {
                if let Some(e) = self.meshes[self.mesh_slot(n)] {
                    let mut mesh = self.app.world_mut().get_mut::<Mesh>(e).unwrap();
                    mesh.active = !mesh.active;
                }
            }
            Action::Touch(n) => {
                if let Some(e) = self.meshes[self.mesh_slot(n)] {
                    self.app
                        .world_mut()
                        .get_mut::<Mesh>(e)
                        .unwrap()
                        .set_changed();
                }
            }
            Action::Respawn(n) => {
                let slot = self.mesh_slot(n);
                if let Some(e) = self.meshes[slot].take() {
                    self.app.world_mut().entity_mut(e).despawn();
                    let mesh = new_mesh(self.slots[slot]);
                    self.meshes[slot] = Some(self.app.world_mut().spawn(mesh).id());
                }
            }
            Action::Blink(n) => {
                let mesh = self.meshes[self.mesh_slot(n)];
                let set_active = |app: &mut App, active: bool| {
                    if let Some(e) = mesh {
                        app.world_mut().get_mut::<Mesh>(e).unwrap().active = active;
                    }
                };
                set_active(&mut self.app, false);
                frames = self.load(deepest);
                set_active(&mut self.app, true);
                frames.push(self.frame());
            }
            Action::Layer(i) => self.toggle_layer(i as usize),
            Action::Reorder(n) => {
                let order = ORDERS[n as usize % ORDERS.len()];
                let mut store = self.app.world_mut().resource_mut::<LayerDescStore>();
                for (i, (id, _)) in LAYERS.iter().enumerate() {
                    store.add_with_order(
                        id.to_string(),
                        LayerDescription::Tiles(Box::default()),
                        Some(order[i]),
                    );
                }
            }
        }
        frames
    }

    /// The sources each hand-over handed over, by terrain tile.
    fn handed(&self) -> [BTreeMap<TileHandle, Vec<ResolvedVectorTileState>>; 2] {
        let world = self.app.world();
        let sorted =
            |sources: &VectorDrapeSources| -> BTreeMap<TileHandle, Vec<ResolvedVectorTileState>> {
                sources
                    .handed
                    .iter()
                    .map(|(t, s)| (*t, s.clone()))
                    .collect()
            };
        [
            sorted(world.resource::<VectorDrapeSources>()),
            sorted(&world.resource::<Full>().0),
        ]
    }

    /// Whether the source tile has a draped feature, read from the world.
    fn has_draped_feature(&self, tc: Entity, handle: TileHandle) -> bool {
        let world = self.app.world();
        world
            .get::<TileCacheManager>(tc)
            .unwrap()
            .rendered_tile_caches
            .get(&handle)
            .and_then(|e| world.get::<RenderedTile>(*e).unwrap().feature_ids.as_ref())
            .is_some_and(|ids| {
                ids.iter().any(|id| {
                    world
                        .get::<FeatureId>(*id)
                        .and_then(|f| f.0)
                        .and_then(|r| world.get::<RenderableFeature>(r))
                        .is_some_and(RenderableFeature::is_draped)
                })
            })
    }

    /// The built tiles without a draped feature.
    fn undraped_tiles(&self) -> BTreeSet<Entity> {
        (0..SOURCES)
            .flat_map(|s| self.rendered_tiles(s).into_iter().map(move |t| (s, t)))
            .filter(|(_, (_, e))| {
                let tile = self.app.world().get::<RenderedTile>(*e).unwrap();
                tile.feature_ids.is_some()
            })
            .filter(|(s, (_, e))| {
                let handle = self
                    .app
                    .world()
                    .get::<RenderedTile>(*e)
                    .unwrap()
                    .tile_handle;
                !self.has_draped_feature(self.sources[*s].1, handle)
            })
            .map(|(_, (_, e))| e)
            .collect()
    }

    /// The rendered tile entities of every source, and the source evictions so far.
    fn census(&mut self) -> (BTreeSet<Entity>, usize) {
        let rendered = (0..SOURCES)
            .flat_map(|s| self.rendered_tiles(s).into_iter().map(|(_, e)| e))
            .collect();
        let evictions = (0..SOURCES).map(|s| self.mock(s).evictions).sum();
        (rendered, evictions)
    }

    fn record_reach(&mut self, before: &(BTreeSet<Entity>, usize), reach: &mut BTreeSet<Reach>) {
        let after = self.census();
        let destroyed = before.0.difference(&after.0).count();
        if destroyed > 0 {
            reach.insert(Reach::RenderedTileDestroyed);
        }
        if after.1 - before.1 > destroyed {
            reach.insert(Reach::RequestedNodeRemoved);
        }
        let sources = self.app.world().resource::<VectorDrapeSources>();
        if sources.counts.kept_over_change > 0 {
            reach.insert(Reach::KeptOverChange);
        }
        if sources.counts.resolved_for_change > 0 {
            reach.insert(Reach::ResolvedForChange);
        }
        if !sources.waiting.is_empty() {
            reach.insert(Reach::Waited);
        }
        if sources.counts.overflowed > 0 {
            reach.insert(Reach::Overflowed);
        }
        let mut found = vec![];
        for resolve in sources.resolves.values() {
            for (_, s) in &resolve.states {
                found.push((s.layer_id.clone(), s.tile_handle));
            }
        }
        for (layer_id, handle) in found {
            let source = LAYERS.iter().find(|(id, _)| *id == layer_id).unwrap().1;
            if !self.has_draped_feature(self.sources[source].1, handle) {
                reach.insert(Reach::SourceWithoutDrapedFeature);
            }
        }
    }
}

fn run(case: &Case, reach: &mut BTreeSet<Reach>) -> Result<(), TestCaseError> {
    let mut explorer = Explorer::new(case);
    let warm = case.warm.then_some(Action::Load);
    for (step, action) in warm.iter().chain(&case.actions).enumerate() {
        let before = explorer.census();
        let undraped = explorer.undraped_tiles();
        let frames = explorer.apply(*action);
        for (frame, (changed, full)) in frames.iter().enumerate() {
            prop_assert_eq!(
                changed,
                full,
                "sameAsResolvingEveryTile: the terrain tiles listed as changed in frame {} of step {} ({:?})",
                frame,
                step,
                action
            );
        }
        let [handed, full] = explorer.handed();
        prop_assert_eq!(
            handed,
            full,
            "sameAsResolvingEveryTile: the sources handed over after step {} ({:?})",
            step,
            action
        );
        explorer.record_reach(&before, reach);
        let (tiles, _) = explorer.census();
        let still_undraped = explorer.undraped_tiles();
        if undraped
            .iter()
            .any(|e| tiles.contains(e) && !still_undraped.contains(e))
        {
            reach.insert(Reach::FirstDrapedFeatureJoined);
        }
    }
    Ok(())
}

/// A node created again over drape sources left under it changes the resolve of the terrain
/// tiles walking from it, though nothing records a drape source for it. With a budget, a
/// requested tile `P` that never loaded, whose children are drawn and nothing above them
/// drapes, goes behind the horizon: its node is removed, while its children keep theirs and
/// drape. The next pass creates `P` again among its parent's children and culls it before
/// visiting it, so `P` records no drape source and its children are not visited.
#[test]
fn it_should_resolve_a_terrain_tile_again_when_its_walk_root_is_created_again() {
    // The second source, fetched down to z3, and a tile of it north-east of lng 0.
    const SOURCE: usize = 1;
    const P: (usize, usize, usize) = (2, 1, 2);
    const CHILDREN: [(usize, usize, usize); 4] = [(4, 2, 3), (5, 2, 3), (4, 3, 3), (5, 3, 3)];
    let mut e = Explorer::new(&Case {
        geographic: false,
        pool: true,
        layers: 0b100,
        warm: false,
        actions: vec![],
    });
    let node = |e: &Explorer, c: (usize, usize, usize)| {
        let qt = e
            .app
            .world()
            .get::<VectorTileQuadtree>(e.sources[SOURCE].0)
            .unwrap();
        qt.qt.leaf(c).map(|leaf| {
            let tile = qt.qt.get(leaf.handle()).unwrap();
            (
                leaf.handle(),
                tile.ready_parent_tile_handle,
                tile.visited_at,
            )
        })
    };
    let terrain = e
        .app
        .world()
        .resource::<TerrainTileQuadtree>()
        .qt
        .leaf(P)
        .unwrap()
        .handle();
    let slot = e.slots.iter().position(|s| *s == terrain).unwrap() as u8;
    let mut frames = vec![];
    let mut step = |e: &mut Explorer, action: Action| {
        frames.extend(e.apply(action));
        let [handed, full] = e.handed();
        assert_eq!(handed, full, "sameAsResolvingEveryTile: after {action:?}");
    };

    // Only the children of `P` load: they are drawn and drape, the tiles above keep loading.
    for c in CHILDREN {
        e.mock(SOURCE).loaded.as_mut().unwrap().insert(c);
    }
    step(&mut e, Action::Traverse);
    for (_, tile) in e.unbuilt(SOURCE) {
        e.construct(tile, true);
    }
    for r in e.unreported(SOURCE) {
        e.report(r);
    }
    step(&mut e, Action::Traverse);
    step(&mut e, Action::Traverse);
    let (p, source, _) = node(&e, P).unwrap();
    let requested = e
        .app
        .world()
        .get::<TileCacheManager>(e.sources[SOURCE].1)
        .unwrap()
        .requested_tile_caches
        .contains_key(&p);
    assert!(
        requested && source.is_none(),
        "P is requested, nothing drapes there"
    );
    let drawn: Vec<TileHandle> = CHILDREN
        .iter()
        .filter_map(|c| node(&e, *c))
        .filter(|(h, source, _)| *source == Some(*h))
        .map(|(h, ..)| h)
        .collect();
    assert!(!drawn.is_empty(), "a child of P drapes itself");
    assert!(e.handed()[1].get(&terrain).is_some_and(|s| !s.is_empty()));

    // `P` goes behind the horizon: its node is removed, and a hand-over in that frame
    // resolves the terrain tile at `P` with nothing to drape there.
    e.look(-90., false);
    step(&mut e, Action::Touch(slot));
    step(&mut e, Action::Traverse);
    assert!(node(&e, P).is_none(), "P's node is removed");
    assert!(e.handed()[1].get(&terrain).is_some_and(Vec::is_empty));

    // The next pass creates `P` again and culls it: the children it has drape there again.
    step(&mut e, Action::Touch(slot));
    step(&mut e, Action::Traverse);
    assert_eq!(
        node(&e, P).map(|(_, source, visited_at)| (source, visited_at)),
        Some((None, 0)),
        "P is created again and not visited"
    );
    let full = e.handed()[1].get(&terrain).cloned().unwrap_or_default();
    assert!(
        !full.is_empty() && full.iter().all(|s| drawn.contains(&s.tile_handle)),
        "the children of P drape the terrain tile at P again: {full:?}"
    );
    for (changed, full) in frames {
        assert_eq!(changed, full, "sameAsResolvingEveryTile: the changed lists");
    }
}

/// Adding a draped layer to a source whose tiles drape leaves what they drape as it is in
/// every frame until the layer's own features join them.
#[test]
fn it_should_keep_draping_the_tiles_of_a_source_a_layer_joins() {
    let mut e = Explorer::new(&Case {
        geographic: false,
        pool: false,
        layers: 0b001,
        warm: false,
        actions: vec![],
    });
    e.apply(Action::Load);
    e.apply(Action::Load);
    let drapes_of = |e: &Explorer, layer: &str| -> Vec<(TileHandle, TileHandle)> {
        let [handed, _] = e.handed();
        handed
            .iter()
            .flat_map(|(terrain, sources)| {
                sources
                    .iter()
                    .filter(|s| s.layer_id == layer)
                    .map(|s| (*terrain, s.tile_handle))
            })
            .collect()
    };
    let drapes = drapes_of(&e, "a");
    let tiles = e.rendered_tiles(0);
    assert!(!drapes.is_empty());

    e.apply(Action::Layer(1));
    let mut frames = 0;
    loop {
        e.traverse();
        frames += 1;
        // A tile that draped nothing drapes once the added features join it.
        let now = drapes_of(&e, "a");
        assert!(drapes.iter().all(|d| now.contains(d)), "in frame {frames}");
        assert_eq!(e.rendered_tiles(0), tiles, "in frame {frames}");
        let supplements = e.supplements(0);
        if supplements.is_empty() {
            break;
        }
        assert!(frames < 10, "the features never join");
        for (held, requester) in supplements {
            e.step_supplement(0, held, requester.unwrap(), true);
        }
    }
    assert!(frames > 1);
    // The terrain tiles take the new layer a few per frame.
    while !e
        .app
        .world()
        .resource::<VectorDrapeSources>()
        .waiting
        .is_empty()
    {
        e.traverse();
        frames += 1;
        assert!(frames < 20, "the terrain tiles never take the layer");
    }
    assert_eq!(drapes_of(&e, "b"), drapes_of(&e, "a"));
    for (_, tile) in tiles {
        let features = &e.app.world().get::<RenderedTile>(tile).unwrap().feature_ids;
        assert_eq!(features.as_ref().unwrap().len(), 2);
    }
}

/// The minimum number of cases that must reach each state.
const MIN_CASES: usize = 3;
/// The case count of the PR runs; a deep run sets `PROPTEST_CASES`.
const PR_CASES: u32 = 128;
/// The seed of the PR runs; a deep run sets `PROPTEST_RNG_SEED`.
const PR_SEED: u64 = 0x6472_6170_655f_6b65;

/// Resolving only the terrain tiles whose resolve can have changed hands over, frame by
/// frame, what resolving every shown terrain tile hands over, and every state the module doc
/// lists is reached.
#[test]
fn drape_hand_over_exploration_hands_over_what_resolving_every_tile_does() {
    let mut config = Config {
        source_file: Some(file!()),
        ..Config::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = PR_CASES;
    }
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    let reach_counts = std::sync::Mutex::new(BTreeMap::<Reach, usize>::new());
    let cases_run = std::sync::atomic::AtomicUsize::new(0);
    let mut runner = TestRunner::new(config);
    let result = runner.run(&case(), |case| {
        cases_run.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut reach = BTreeSet::new();
        let result = run(&case, &mut reach);
        let mut counts = reach_counts.lock().unwrap();
        for r in reach {
            *counts.entry(r).or_default() += 1;
        }
        result
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    let counts = reach_counts.into_inner().unwrap();
    println!(
        "drape hand-over: {} cases, reached (cases): {counts:?}",
        cases_run.into_inner()
    );
    for r in [
        Reach::KeptOverChange,
        Reach::ResolvedForChange,
        Reach::Waited,
        Reach::SourceWithoutDrapedFeature,
        Reach::RenderedTileDestroyed,
        Reach::RequestedNodeRemoved,
        Reach::Overflowed,
        Reach::FirstDrapedFeatureJoined,
    ] {
        let n = counts.get(&r).copied().unwrap_or(0);
        assert!(
            n >= MIN_CASES,
            "{r:?} reached by {n} cases, fewer than {MIN_CASES}"
        );
    }
}
