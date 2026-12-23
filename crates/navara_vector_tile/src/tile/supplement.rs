//! Supplements: the features of the layers that joined a source, built for a
//! tile that was built without them.
//!
//! The source's data is freed once a tile is built, so a supplement fetches
//! it again, builds only its layers, and hands their features to the tile
//! once every one of them is rendered. Until then the tile keeps drawing what
//! it has: the traversal does not see the supplement.

use std::ops::ControlFlow;

use bevy_ecs::prelude::*;
use navara_buffer_store::BufferStore;
use navara_component::{Deleted, Priority, Rendered};
use navara_data_requester::{DataManager, DataRequesterStatus};
use navara_feature_component::{
    batch::{BatchTable, BatchedFeature},
    id::FeatureId,
    render::RenderableFeature,
};
use navara_layer::{LayerId, LayerStore};
use navara_memory::TileCost;
use navara_tile_component::{TileHandle, VectorTile, VectorTileQuadtree};
use rustc_hash::FxHashMap;

use crate::{
    AddedSourceLayers, VectorResolveRevision, VectorTileFeatureMarker, VectorTileSourceResources,
    data_requester::VectorTileDataRequesterQuery,
    layer::tile_cache_manager::TileCacheManager,
    source::{SupplementRequest, TileSource, VectorTileSource},
};

use super::render::{OwningVectorTile, RenderedTile, VectorTileGpuCost};
use super::system::{build_tile_features, destroy_rendered_tile};
use super::traverse::activate_if_changed;

/// The features of `layer_ids` on their way to a built tile.
pub struct TileSupplement {
    /// Holds the features in a [`RenderedTile`] of its own, with their cost,
    /// until they join the tile's.
    pub entity: Entity,
    pub layer_ids: Vec<String>,
    state: SupplementState,
}

enum SupplementState {
    /// The source has not said yet where the data is.
    Unrequested,
    Requested(Entity),
    /// The build reads the requester's data, which goes with the requester. A
    /// build that fails stays here: the tile keeps what it draws.
    Building(Entity),
    /// The tile stays without these layers, and is not pooled, so that a
    /// revisit builds it again.
    Failed,
}

impl TileSupplement {
    pub(crate) fn requester(&self) -> Option<Entity> {
        match self.state {
            SupplementState::Requested(e) | SupplementState::Building(e) => Some(e),
            SupplementState::Unrequested | SupplementState::Failed => None,
        }
    }

    /// Whether another layer can still be built from the same data.
    fn takes_layers(&self) -> bool {
        matches!(
            self.state,
            SupplementState::Unrequested | SupplementState::Requested(_)
        )
    }

    fn cancel(
        self,
        commands: &mut Commands,
        rendered_tiles: &mut Query<&mut RenderedTile>,
        features: &Query<(&FeatureId, &LayerId)>,
        batched_features: &Query<&BatchedFeature>,
        layer_store: Option<&mut LayerStore>,
    ) {
        if let Ok(mut held) = rendered_tiles.get_mut(self.entity) {
            let removed = held.destroy(commands, features, batched_features);
            if let Some(layer_store) = layer_store {
                for (layer_id, features) in removed {
                    layer_store.remove_features(&layer_id, &features);
                }
            }
        }
        if let Some(requester) = self.requester() {
            commands.entity(requester).insert(Deleted);
        }
        commands.entity(self.entity).despawn();
    }
}

/// The unfinished supplements of a source's tiles. Each tile in it is a
/// rendered, unpooled one.
#[derive(Default)]
pub struct TileSupplements(FxHashMap<TileHandle, Vec<TileSupplement>>);

impl TileSupplements {
    pub fn contains_tile(&self, handle: &TileHandle) -> bool {
        self.0.contains_key(handle)
    }

    /// Whether `entity` holds the features of a supplement of the tile.
    pub fn is_held_by(&self, handle: &TileHandle, entity: Entity) -> bool {
        self.of(handle).iter().any(|s| s.entity == entity)
    }

    /// Whether `requester` fetches the data of a supplement of the tile.
    pub fn is_requested_by(&self, handle: &TileHandle, requester: Entity) -> bool {
        self.of(handle)
            .iter()
            .any(|s| s.requester() == Some(requester))
    }

    pub fn of(&self, handle: &TileHandle) -> &[TileSupplement] {
        self.0.get(handle).map_or(&[], Vec::as_slice)
    }

    fn add(&mut self, commands: &mut Commands, handle: TileHandle, layer_ids: &[String]) {
        let supplements = self.0.entry(handle).or_default();
        if let Some(open) = supplements.iter_mut().find(|s| s.takes_layers()) {
            open.layer_ids.extend_from_slice(layer_ids);
            return;
        }
        // `Rendered`: `transfer_mesh` builds the tiles without it.
        let entity = commands
            .spawn((
                RenderedTile {
                    tile_handle: handle,
                    feature_ids: None,
                },
                Rendered,
            ))
            .id();
        supplements.push(TileSupplement {
            entity,
            layer_ids: layer_ids.to_vec(),
            state: SupplementState::Unrequested,
        });
    }

    /// Cancels the supplements of a tile being destroyed.
    pub(crate) fn cancel_tile(
        &mut self,
        commands: &mut Commands,
        layer_store: &mut LayerStore,
        handle: &TileHandle,
        rendered_tiles: &mut Query<&mut RenderedTile>,
        features: &Query<(&FeatureId, &LayerId)>,
        batched_features: &Query<&BatchedFeature>,
    ) {
        for supplement in self.0.remove(handle).unwrap_or_default() {
            supplement.cancel(
                commands,
                rendered_tiles,
                features,
                batched_features,
                Some(layer_store),
            );
        }
    }

    /// Takes a deleted layer out of every supplement, and cancels those left
    /// without a layer. The caller removes the layer from the `LayerStore`.
    pub(crate) fn remove_layer(
        &mut self,
        commands: &mut Commands,
        layer_id: &LayerId,
        rendered_tiles: &mut Query<&mut RenderedTile>,
        features: &Query<(&FeatureId, &LayerId)>,
        batched_features: &Query<&BatchedFeature>,
    ) {
        self.0.retain(|_, supplements| {
            for mut supplement in std::mem::take(supplements) {
                supplement.layer_ids.retain(|id| *id != layer_id.0);
                if supplement.layer_ids.is_empty() {
                    supplement.cancel(commands, rendered_tiles, features, batched_features, None);
                    continue;
                }
                if let Ok(mut held) = rendered_tiles.get_mut(supplement.entity) {
                    held.destroy_features_for_layer(commands, features, batched_features, layer_id);
                }
                supplements.push(supplement);
            }
            !supplements.is_empty()
        });
    }
}

/// Starts a supplement for every tile in use of the sources a layer joined
/// ([`AddedSourceLayers`]). A pooled tile is destroyed instead: it draws
/// nothing, and a revisit builds it with the source's current layers.
#[allow(clippy::too_many_arguments)]
pub fn supplement_source_tiles(
    mut commands: Commands,
    mut layer_store: ResMut<LayerStore>,
    joined: Query<(Entity, &VectorTileSourceResources, &AddedSourceLayers)>,
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tcs: Query<&mut TileCacheManager>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    features: Query<(&FeatureId, &LayerId)>,
    batched_features: Query<&BatchedFeature>,
    mut tile_sources: Query<&mut TileSource>,
) {
    for (source_entity, resources, added) in &joined {
        if let (Ok(mut qt), Ok(mut tc)) = (
            qts.get_mut(resources.quadtree),
            tcs.get_mut(resources.tile_cache_manager),
        ) {
            let tc = &mut *tc;
            let pooled: Vec<TileHandle> = tc.retained.keys().copied().collect();
            for handle in pooled {
                destroy_rendered_tile(
                    &mut commands,
                    &mut layer_store,
                    &mut qt,
                    tc,
                    &mut tile_sources,
                    source_entity,
                    handle,
                    &mut rendered_tiles,
                    &features,
                    &batched_features,
                );
            }
            for handle in tc.rendered_tile_caches.keys() {
                tc.supplements.add(&mut commands, *handle, &added.layer_ids);
            }
        }
        commands.entity(source_entity).remove::<AddedSourceLayers>();
    }
}

/// Moves every unfinished supplement on: asks for its data, builds its
/// features once the data is there, and joins them to the tile's once the
/// frontend rendered them all.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn advance_supplements(
    mut commands: Commands,
    mut batch_table: ResMut<BatchTable>,
    mut buf: ResMut<BufferStore>,
    mut data_manager: ResMut<DataManager>,
    mut revision: ResMut<VectorResolveRevision>,
    mut sources: Query<(&VectorTileSourceResources, &mut TileSource), Without<Deleted>>,
    qts: Query<&VectorTileQuadtree>,
    mut tcs: Query<&mut TileCacheManager>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    data_requesters: VectorTileDataRequesterQuery,
    features: Query<&FeatureId, With<VectorTileFeatureMarker>>,
    mut renderable_features: Query<&mut RenderableFeature>,
) {
    for (resources, mut source) in &mut sources {
        // Read first: a mutable access marks the manager changed.
        if tcs
            .get(resources.tile_cache_manager)
            .is_ok_and(|tc| tc.supplements.0.is_empty())
        {
            continue;
        }
        let (Ok(qt), Ok(mut tc)) = (
            qts.get(resources.quadtree),
            tcs.get_mut(resources.tile_cache_manager),
        ) else {
            continue;
        };
        let tc = &mut *tc;
        let drapes = resources.source_id.traversal_config().has_clamp_to_ground;

        tc.supplements.0.retain(|handle, supplements| {
            let tile_entity = tc.rendered_tile_caches[handle];
            let tile = qt.qt.get(*handle).expect("a rendered tile keeps its node");
            supplements.retain_mut(|supplement| {
                let joins = advance(
                    supplement,
                    *handle,
                    tile,
                    tile_entity,
                    &mut *source.0,
                    &mut commands,
                    &mut batch_table,
                    &mut buf,
                    &mut data_manager,
                    &mut rendered_tiles,
                    &data_requesters,
                    &features,
                    &renderable_features,
                )
                .is_break();
                if !joins {
                    return true;
                }
                join(
                    supplement,
                    tile_entity,
                    &mut commands,
                    &mut rendered_tiles,
                    &features,
                    &mut renderable_features,
                );
                // A tile that had no features is activated by the next pass.
                tc.needs_update = true;
                // It may have had none to drape either.
                if drapes {
                    revision.bump();
                }
                false
            });
            !supplements.is_empty()
        });
    }
}

/// Moves one supplement on, and breaks once its features can join the tile's.
#[allow(clippy::too_many_arguments)]
fn advance(
    supplement: &mut TileSupplement,
    handle: TileHandle,
    tile: &VectorTile,
    tile_entity: Entity,
    source: &mut dyn VectorTileSource,
    commands: &mut Commands,
    batch_table: &mut BatchTable,
    buf: &mut BufferStore,
    data_manager: &mut DataManager,
    rendered_tiles: &mut Query<&mut RenderedTile>,
    data_requesters: &VectorTileDataRequesterQuery,
    features: &Query<&FeatureId, With<VectorTileFeatureMarker>>,
    renderable_features: &Query<&mut RenderableFeature>,
) -> ControlFlow<()> {
    match supplement.state {
        SupplementState::Unrequested => {
            match source.request_supplement(
                commands,
                tile,
                handle,
                buf,
                data_manager,
                Priority::Medium,
            ) {
                SupplementRequest::Requested(e) => {
                    supplement.state = SupplementState::Requested(e);
                }
                SupplementRequest::Locating => {}
                SupplementRequest::NoData => supplement.state = SupplementState::Failed,
            }
        }
        SupplementState::Requested(requester) => {
            let Ok((_, data)) = data_requesters.get(requester) else {
                return ControlFlow::Continue(());
            };
            match data.status {
                DataRequesterStatus::Pending => {}
                DataRequesterStatus::Fail => {
                    commands.entity(requester).insert(Deleted);
                    supplement.state = SupplementState::Failed;
                }
                DataRequesterStatus::Success => {
                    if let Ok(mut held) = rendered_tiles.get_mut(supplement.entity) {
                        build_tile_features(
                            commands,
                            batch_table,
                            buf,
                            source,
                            tile,
                            supplement.entity,
                            &mut held,
                            &tile.load_order(),
                            Some(data),
                            Some(&supplement.layer_ids),
                        );
                        supplement.state = SupplementState::Building(requester);
                    }
                }
            }
        }
        SupplementState::Building(_) => {
            let is_tile_parsed = rendered_tiles
                .get(tile_entity)
                .is_ok_and(|tile| tile.feature_ids.is_some());
            let is_built = rendered_tiles
                .get(supplement.entity)
                .is_ok_and(|held| is_every_feature_rendered(held, features, renderable_features));
            if is_tile_parsed && is_built {
                return ControlFlow::Break(());
            }
        }
        SupplementState::Failed => {}
    }
    ControlFlow::Continue(())
}

fn is_every_feature_rendered(
    held: &RenderedTile,
    features: &Query<&FeatureId, With<VectorTileFeatureMarker>>,
    renderable_features: &Query<&mut RenderableFeature>,
) -> bool {
    held.feature_ids.as_ref().is_some_and(|ids| {
        ids.iter().all(|id| {
            features
                .get(*id)
                .ok()
                .and_then(|id| renderable_features.get(id.0?).ok())
                .is_some_and(|renderable| renderable.is_rendered())
        })
    })
}

/// Hands the supplement's features to the tile, drawn when the tile is, and
/// its cost with them.
fn join(
    supplement: &TileSupplement,
    tile_entity: Entity,
    commands: &mut Commands,
    rendered_tiles: &mut Query<&mut RenderedTile>,
    features: &Query<&FeatureId, With<VectorTileFeatureMarker>>,
    renderable_features: &mut Query<&mut RenderableFeature>,
) {
    let added = rendered_tiles
        .get_mut(supplement.entity)
        .ok()
        .and_then(|mut held| held.feature_ids.take())
        .unwrap_or_default();
    let renderable_of = |feature: &Entity| features.get(*feature).ok().and_then(|id| id.0);

    if let Ok(mut tile) = rendered_tiles.get_mut(tile_entity)
        && let Some(feature_ids) = tile.feature_ids.as_mut()
    {
        let is_drawn = !feature_ids.is_empty()
            && feature_ids.iter().all(|feature| {
                renderable_of(feature)
                    .and_then(|e| renderable_features.get(e).ok())
                    .is_some_and(|renderable| renderable.is_active())
            });
        for renderable in added.iter().filter_map(renderable_of) {
            if let Ok(renderable) = renderable_features.get_mut(renderable) {
                activate_if_changed(renderable, is_drawn);
            }
        }
        feature_ids.extend_from_slice(&added);
    }

    if let Some(requester) = supplement.requester() {
        commands.entity(requester).insert(Deleted);
    }
    let held = supplement.entity;
    commands.queue(move |world: &mut World| join_cost(world, tile_entity, held, &added));
}

fn join_cost(world: &mut World, tile: Entity, held: Entity, features: &[Entity]) {
    let added = world
        .get_entity_mut(held)
        .ok()
        .and_then(|mut e| e.take::<VectorTileGpuCost>());
    world.despawn(held);
    for feature in features {
        if let Ok(mut feature) = world.get_entity_mut(*feature) {
            feature.insert(OwningVectorTile(tile));
        }
    }
    let (Some(added), Ok(mut tile)) = (added, world.get_entity_mut(tile)) else {
        return;
    };
    let mut cost = tile.take::<VectorTileGpuCost>().unwrap_or_default();
    cost.absorb(added);
    let cpu = tile.get::<TileCost>().map_or(0, |c| c.cpu);
    let gpu_est = cost.total();
    // Re-inserting `TileCost` keeps the ledger in step through its hooks.
    tile.insert((TileCost { cpu, gpu_est }, cost));
}

#[cfg(test)]
impl TileSupplements {
    /// Adds a supplement of `layer_id` whose data `requester` fetches.
    pub(crate) fn insert_requested(
        &mut self,
        handle: TileHandle,
        entity: Entity,
        requester: Entity,
        layer_id: &str,
    ) {
        self.0.entry(handle).or_default().push(TileSupplement {
            entity,
            layer_ids: vec![layer_id.to_string()],
            state: SupplementState::Requested(requester),
        });
    }
}

#[cfg(test)]
mod tests {
    use bevy_app::App;
    use bevy_ecs::system::RunSystemOnce;
    use navara_core::TileXYZ;
    use navara_data_requester::DataRequester;
    use navara_memory::MemoryLedger;

    use super::*;
    use crate::tile::system::keep_drawn_descendants_tests::{MockSource, Scene, setup};

    /// A source with a built and drawn root tile that costs 10 bytes.
    struct Drawn {
        app: App,
        scene: Scene,
        handle: TileHandle,
        tile: Entity,
        feature: Entity,
    }

    impl Drawn {
        fn new() -> Self {
            let (mut app, scene) = setup();
            app.init_resource::<LayerStore>();
            app.init_resource::<BatchTable>();
            app.init_resource::<MemoryLedger>();
            let world = app.world_mut();
            let mut qt = world.get_mut::<VectorTileQuadtree>(scene.quadtree).unwrap();
            qt.qt
                .initialize_zero(&|(x, y, z)| VectorTile::new(TileXYZ { x, y, z }, 0., 0.));
            let handle = qt.qt.zero().unwrap().handle();
            let tile = world
                .spawn((
                    TileCost {
                        cpu: 0,
                        gpu_est: 10,
                    },
                    VectorTileGpuCost::new(10),
                ))
                .id();
            world
                .get_mut::<TileCacheManager>(scene.tile_cache_manager)
                .unwrap()
                .rendered_tile_caches
                .insert(handle, tile);
            let mut drawn = Self {
                app,
                scene,
                handle,
                tile,
                feature: Entity::PLACEHOLDER,
            };
            drawn.feature = drawn.spawn_feature("first", tile, true);
            let feature_ids = Some(vec![drawn.feature]);
            drawn.app.world_mut().entity_mut(tile).insert(RenderedTile {
                tile_handle: handle,
                feature_ids,
            });
            drawn
        }

        /// A rendered feature of the layer, held by `held`.
        fn spawn_feature(&mut self, layer: &str, held: Entity, active: bool) -> Entity {
            let world = self.app.world_mut();
            let renderable = world
                .spawn(RenderableFeature::Point {
                    coordinates: Default::default(),
                    crs: Default::default(),
                    active,
                    material: Default::default(),
                    transform: Default::default(),
                    feature_id: Entity::PLACEHOLDER,
                    render_info: navara_feature_component::render::PointRenderInformation {
                        is_rendered: true,
                        ..Default::default()
                    },
                    geometry: Default::default(),
                    feature_batch_id: 0,
                    batch_length: 0,
                })
                .id();
            world
                .spawn((
                    FeatureId(Some(renderable)),
                    LayerId(layer.to_string()),
                    OwningVectorTile(held),
                    VectorTileFeatureMarker,
                ))
                .id()
        }

        fn add_layer(&mut self, id: &str) {
            let world = self.app.world_mut();
            world
                .get_mut::<TileSource>(self.scene.source)
                .unwrap()
                .downcast_mut::<MockSource>()
                .unwrap()
                .layers
                .push(id.to_string());
            world
                .entity_mut(self.scene.source)
                .insert(AddedSourceLayers {
                    layer_ids: vec![id.to_string()],
                });
            world.run_system_once(supplement_source_tiles).unwrap();
        }

        fn advance(&mut self) {
            self.app
                .world_mut()
                .run_system_once(advance_supplements)
                .unwrap();
        }

        fn supplements(&self) -> &[TileSupplement] {
            self.app
                .world()
                .get::<TileCacheManager>(self.scene.tile_cache_manager)
                .unwrap()
                .supplements
                .of(&self.handle)
        }

        fn answer(&mut self, status: DataRequesterStatus) -> Entity {
            let requester = self.supplements()[0].requester().unwrap();
            self.app
                .world_mut()
                .get_mut::<DataRequester>(requester)
                .unwrap()
                .status = status;
            requester
        }

        fn is_active(&self, feature: Entity) -> bool {
            let world = self.app.world();
            let renderable = world.get::<FeatureId>(feature).unwrap().0.unwrap();
            let renderable = world.get::<RenderableFeature>(renderable).unwrap();
            renderable.is_active()
        }

        fn is_deleted(&self, e: Entity) -> bool {
            self.app.world().get::<Deleted>(e).is_some()
        }

        fn features(&self) -> &[Entity] {
            let tile = self.app.world().get::<RenderedTile>(self.tile).unwrap();
            tile.feature_ids.as_ref().unwrap()
        }

        fn ledger(&self) -> u64 {
            self.app.world().resource::<MemoryLedger>().gpu_bytes_est
        }
    }

    /// The cost of an added layer's features, with what the frontend measured
    /// of them, is charged once: to the supplement until they join the tile,
    /// then to the tile, and it is gone with the tile.
    #[test]
    fn it_should_move_the_cost_to_the_tile_the_features_join() {
        let mut drawn = Drawn::new();
        drawn.add_layer("added");
        drawn.advance();
        let requester = drawn.answer(DataRequesterStatus::Success);
        drawn.advance();
        assert!(!drawn.is_deleted(requester), "the build reads the data");
        assert_eq!(drawn.ledger(), 10);

        let held = drawn.supplements()[0].entity;
        let added = drawn.spawn_feature("added", held, false);
        let mut cost = VectorTileGpuCost::new(5);
        cost.set_js_measured(added, 7);
        let mut held = drawn.app.world_mut().entity_mut(held);
        held.insert((
            TileCost {
                cpu: 0,
                gpu_est: cost.total(),
            },
            cost,
        ));
        held.get_mut::<RenderedTile>().unwrap().feature_ids = Some(vec![added]);
        assert_eq!(drawn.ledger(), 22);

        drawn.advance();
        assert!(drawn.supplements().is_empty());
        assert_eq!(drawn.features(), [drawn.feature, added]);
        assert!(drawn.is_active(added), "drawn with the drawn tile");
        assert!(drawn.is_deleted(requester));
        assert_eq!(drawn.ledger(), 22);
        let tile = drawn.tile;
        let world = drawn.app.world_mut();
        assert_eq!(world.get::<TileCost>(tile).unwrap().gpu_est, 22);
        assert_eq!(world.get::<OwningVectorTile>(added).unwrap().0, tile);

        // A feature that goes takes what was measured of it along.
        world.despawn(added);
        world.flush();
        assert_eq!(world.get::<TileCost>(tile).unwrap().gpu_est, 15);
        world.despawn(tile);
        assert_eq!(drawn.ledger(), 0);
    }

    /// The tile keeps what it draws when the data of an added layer cannot be
    /// loaded, and the failure is not asked for again.
    #[test]
    fn it_should_keep_the_tile_when_the_data_of_an_added_layer_fails() {
        let mut drawn = Drawn::new();
        drawn.add_layer("added");
        drawn.advance();
        let requester = drawn.answer(DataRequesterStatus::Fail);
        drawn.advance();
        drawn.advance();

        assert!(drawn.is_deleted(requester));
        assert_eq!(drawn.features(), [drawn.feature]);
        assert!(matches!(
            drawn.supplements(),
            [TileSupplement {
                state: SupplementState::Failed,
                ..
            }]
        ));
    }

    /// Layers added one after another are built from one fetch while its data
    /// is on its way, and the next one from another once the build has started.
    #[test]
    fn it_should_fetch_once_for_the_layers_added_before_the_data_arrives() {
        let mut drawn = Drawn::new();
        drawn.add_layer("second");
        drawn.advance();
        drawn.add_layer("third");
        assert_eq!(drawn.supplements().len(), 1);
        assert_eq!(drawn.supplements()[0].layer_ids, ["second", "third"]);

        drawn.answer(DataRequesterStatus::Success);
        drawn.advance();
        drawn.add_layer("fourth");
        assert_eq!(drawn.supplements().len(), 2);
        assert_eq!(drawn.supplements()[1].layer_ids, ["fourth"]);
    }

    /// Deleting a layer on its way leaves the other layers' data on its way,
    /// and cancels a fetch no layer is left for.
    #[test]
    fn it_should_cancel_the_fetch_once_its_last_layer_is_deleted() {
        let mut drawn = Drawn::new();
        drawn.add_layer("second");
        drawn.add_layer("third");
        drawn.advance();
        let (requester, held) = {
            let supplement = &drawn.supplements()[0];
            (supplement.requester().unwrap(), supplement.entity)
        };

        for (layer, is_cancelled) in [("second", false), ("third", true)] {
            drawn
                .app
                .world_mut()
                .run_system_once(
                    move |mut commands: Commands,
                          mut tcs: Query<&mut TileCacheManager>,
                          mut rendered_tiles: Query<&mut RenderedTile>,
                          features: Query<(&FeatureId, &LayerId)>,
                          batched_features: Query<&BatchedFeature>| {
                        for mut tc in &mut tcs {
                            tc.supplements.remove_layer(
                                &mut commands,
                                &LayerId(layer.to_string()),
                                &mut rendered_tiles,
                                &features,
                                &batched_features,
                            );
                        }
                    },
                )
                .unwrap();
            assert_eq!(drawn.supplements().is_empty(), is_cancelled, "{layer}");
            assert_eq!(drawn.is_deleted(requester), is_cancelled, "{layer}");
            assert_eq!(drawn.app.world().get_entity(held).is_err(), is_cancelled);
        }
        assert_eq!(drawn.features(), [drawn.feature]);
    }
}
