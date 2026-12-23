use std::collections::HashMap;
use std::sync::Arc;

use bevy_ecs::{
    entity::Entity,
    query::{Added, Has, Without},
    system::{Commands, Query, Res, ResMut},
};

use navara_component::Deleted;
use navara_core::is_pmtiles_url;
use navara_feature_component::{
    Dormant,
    batch::{BatchedFeature, UntransferredFeatureMaterials},
    emit_dormant_change,
    id::FeatureId,
    polygon::UpdatePolygon,
    render::RenderableFeature,
};
use navara_layer::{DeleteMvtLayerMarker, LayerId, LayerStore, MvtLayer, UpdateMvtLayerMarker};
use navara_material::Appearance;
use navara_tile_component::VectorTileQuadtree;
use navara_vector_tile::{
    AddedSourceLayers, LayerResources, RenderedTile, TileCacheManager, TileSource,
    VectorTileSource, VectorTileSourceCache, VectorTileSourceResources,
};

use navara_pmtiles::PmtilesSource;

use crate::pmtiles_decoder::MvtPmtilesDecoder;
use crate::source::{MvtSource, OwnedMatchedLayerInfo};
use crate::source_cache::MvtSourceId;

/// Prepares layer resources for newly added MVT layers.
pub fn prepare_layer_resource(
    mut commands: Commands,
    mvt_layers: Query<(Entity, &MvtLayer), Added<MvtLayer>>,
    source_store: Res<navara_source::SourceStore>,
    mut source_cache: ResMut<VectorTileSourceCache>,
    mut source_query: Query<(&mut VectorTileSourceResources, Option<&mut TileSource>)>,
) {
    let mut layer_source_map: HashMap<navara_vector_tile::SourceId, Vec<Entity>> = HashMap::new();

    for (layer_entity, layer) in &mvt_layers {
        // Resolve the referenced source; its URL + zoom/sse drive traversal.
        let Some(source) = layer
            .source_id
            .as_deref()
            .and_then(|id| source_store.get(id))
        else {
            continue;
        };
        let Some(url) = source.url() else {
            continue;
        };
        let Some(source_id) =
            navara_vector_tile::SourceId::from_mvt_layer(layer, url.to_owned(), source)
        else {
            continue;
        };
        layer_source_map
            .entry(source_id)
            .or_default()
            .push(layer_entity);
    }

    for (source_id, layer_entities) in layer_source_map {
        if let Some(existing) = source_cache.get_source(&source_id) {
            if let Ok((mut source, mut tile_source)) = source_query.get_mut(existing) {
                let quadtree = source.quadtree;
                let tile_cache_manager = source.tile_cache_manager;

                let mut added = Vec::with_capacity(layer_entities.len());
                for &layer_entity in &layer_entities {
                    source.add_layer_ref(layer_entity);
                    let layer_id = mvt_layers
                        .get(layer_entity)
                        .map(|(_, l)| l.layer_id.clone())
                        .unwrap_or_default();
                    // Add layer info to the source (MVT directly, or PMTiles via
                    // its injected MVT decoder — `with_source_layers` handles both).
                    if let Ok((_, layer)) = mvt_layers.get(layer_entity)
                        && let Some(ts) = tile_source.as_mut()
                    {
                        push_layer_info(ts, owned_layer_info(layer));
                    }
                    added.push(layer_id.clone());
                    commands.entity(layer_entity).insert(LayerResources {
                        layer_id,
                        source: existing,
                        quadtree,
                        tile_cache_manager,
                    });
                }
                // Nothing parses a built tile again, so those of the source
                // are given the new layers' features separately.
                commands
                    .entity(existing)
                    .insert(AddedSourceLayers { layer_ids: added });
            }
        } else {
            let owned_layers: Vec<OwnedMatchedLayerInfo> = layer_entities
                .iter()
                .filter_map(|&e| {
                    mvt_layers
                        .get(e)
                        .ok()
                        .map(|(_, layer)| owned_layer_info(layer))
                })
                .collect();

            let (source_entity, quadtree, tile_cache_manager) = create_new_source(
                &mut commands,
                &mut source_cache,
                source_id,
                layer_entities.clone(),
                owned_layers,
            );

            for layer_entity in layer_entities {
                let layer_id = mvt_layers
                    .get(layer_entity)
                    .map(|(_, l)| l.layer_id.clone())
                    .unwrap_or_default();
                commands.entity(layer_entity).insert(LayerResources {
                    layer_id,
                    source: source_entity,
                    quadtree,
                    tile_cache_manager,
                });
            }
        }
    }
}

/// Run `f` against a source's layer list, whether it's an [`MvtSource`] (which
/// holds the layers directly) or a [`PmtilesSource`] (which holds them inside
/// its injected [`MvtPmtilesDecoder`]).
///
/// Uses a callback rather than returning `&mut Vec` so the transient downcast
/// borrow doesn't escape — returning it conditionally trips the borrow checker.
fn with_source_layers<R>(
    tile_source: &mut TileSource,
    f: impl FnOnce(&mut Vec<OwnedMatchedLayerInfo>) -> R,
) -> Option<R> {
    if let Some(s) = tile_source.downcast_mut::<MvtSource>() {
        return Some(f(&mut s.layers));
    }
    if let Some(s) = tile_source.downcast_mut::<PmtilesSource>()
        && let Some(d) = s
            .decoder_mut()
            .as_any_mut()
            .downcast_mut::<MvtPmtilesDecoder>()
    {
        return Some(f(&mut d.layers));
    }
    None
}

/// Append a layer's info to whichever source kind backs `tile_source`.
fn push_layer_info(tile_source: &mut TileSource, info: OwnedMatchedLayerInfo) {
    with_source_layers(tile_source, |layers| layers.push(info));
}

/// Drop the layer `layer_id` from the source so new tiles stop generating its geometry.
fn retain_layers_except(tile_source: &mut TileSource, layer_id: &str) {
    with_source_layers(tile_source, |layers| {
        layers.retain(|l| l.layer_id != layer_id);
    });
}

/// Apply an appearance update to the matching layer inside the source, and
/// return its updated appearances.
fn set_layer_appearances(
    tile_source: &mut TileSource,
    layer_id: &str,
    appearance: &Appearance,
) -> Option<Arc<Vec<Appearance>>> {
    with_source_layers(tile_source, |layers| {
        let owned = layers.iter_mut().find(|l| l.layer_id == layer_id)?;
        // Copy-on-write: the parses in flight share the previous appearances
        // until the caller hands them the updated ones.
        for a in Arc::make_mut(&mut owned.appearances) {
            a.set(appearance);
        }
        Some(Arc::clone(&owned.appearances))
    })
    .flatten()
}

/// Drops a removed layer from the parses in flight, which would finalize its
/// features after the removal.
#[cfg(feature = "delegated_worker")]
fn drop_layer_from_parses(
    parsing: &mut Query<&mut crate::geometry::MvtParseFinalizeContext>,
    layer_id: &str,
) {
    for mut parse in parsing {
        parse.appearances.retain(|(id, _)| id != layer_id);
    }
}

fn owned_layer_info(layer: &MvtLayer) -> OwnedMatchedLayerInfo {
    let limit_layers = layer.source_layers.clone();
    OwnedMatchedLayerInfo {
        layer_id: layer.layer_id.clone(),
        appearances: Arc::new(layer.appearances.clone()),
        limit_layers,
    }
}

fn create_new_source(
    commands: &mut Commands,
    source_cache: &mut ResMut<VectorTileSourceCache>,
    source_id: navara_vector_tile::SourceId,
    layer_entities: Vec<Entity>,
    owned_layers: Vec<OwnedMatchedLayerInfo>,
) -> (Entity, Entity, Entity) {
    let quadtree = commands
        .spawn(VectorTileQuadtree::new_with_linear_qt())
        .id();
    let tile_cache_manager = commands.spawn(TileCacheManager::default()).id();

    let url = source_id.key.clone();

    // The URL form chooses the source implementation: a `.pmtiles` archive is
    // resolved through PmtilesSource, everything else is an MVT URL template.
    // Both share the identical decode path downstream.
    let source: Box<dyn VectorTileSource> = if is_pmtiles_url(&url) {
        Box::new(PmtilesSource::new(
            url,
            Box::new(MvtPmtilesDecoder {
                layers: owned_layers,
            }),
        ))
    } else {
        Box::new(MvtSource {
            url,
            layers: owned_layers,
            max_zoom: source_id.traversal_config().max_zoom,
        })
    };

    let source_entity = commands
        .spawn((
            VectorTileSourceResources::new(
                source_id.clone(),
                quadtree,
                tile_cache_manager,
                layer_entities,
            ),
            TileSource(source),
        ))
        .id();

    source_cache.register_source(source_id, source_entity);

    (source_entity, quadtree, tile_cache_manager)
}

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn update_mvt_layer(
    mut commands: Commands,
    mut layers: Query<(Entity, &mut MvtLayer, Option<&LayerResources>)>,
    mut layer_store: ResMut<LayerStore>,
    updated: Query<(Entity, &UpdateMvtLayerMarker)>,
    mut features: Query<(&mut RenderableFeature, Has<Dormant>), Without<Deleted>>,
    mut untransferred: UntransferredFeatureMaterials,
    #[cfg(feature = "delegated_worker")] mut parsing: Query<
        &mut crate::geometry::MvtParseFinalizeContext,
    >,
    mut tile_sources: Query<&mut TileSource>,
    source_store: Res<navara_source::SourceStore>,
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tc: Query<&mut TileCacheManager>,
    feature_ids: Query<(&FeatureId, &LayerId)>,
    batched_features: Query<&BatchedFeature>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    mut sources: Query<&mut VectorTileSourceResources>,
    mut source_cache: ResMut<VectorTileSourceCache>,
) {
    for (e, u) in &updated {
        let layer_id = u.layer_id.clone();

        untransferred.update(&layer_id, &u.appearance);

        for (layer_entity, mut layer, layer_res) in &mut layers {
            if layer.layer_id != layer_id {
                continue;
            }

            for appearance in &mut layer.appearances {
                appearance.set(&u.appearance);
            }

            // A field that sets how deep tiles are traversed (a scatter's
            // `density`, `maxPerTile`, `spacing`) changes the layer's source
            // key: rebuild the layer on the source with the new key, as a
            // delete and an add would.
            if let Some(layer_res) = layer_res
                && let Some(source) = layer
                    .source_id
                    .as_deref()
                    .and_then(|id| source_store.get(id))
                && let Some(url) = source.url()
                && let Some(source_id) =
                    navara_vector_tile::SourceId::from_mvt_layer(&layer, url.to_owned(), source)
                && sources
                    .get(layer_res.source)
                    .is_ok_and(|s| s.source_id != source_id)
            {
                layer_res.destroy(
                    layer_entity,
                    &LayerId(layer_id.clone()),
                    &mut commands,
                    &mut qts,
                    &mut tc,
                    &feature_ids,
                    &batched_features,
                    &mut rendered_tiles,
                    &mut sources,
                    &mut source_cache,
                );
                if let Ok(mut tile_source) = tile_sources.get_mut(layer_res.source) {
                    retain_layers_except(&mut tile_source, &layer_id);
                }
                #[cfg(feature = "delegated_worker")]
                drop_layer_from_parses(&mut parsing, &layer_id);
                layer_store.remove(&layer_id);
                // Inserted again, the layer is `Added` for `prepare_layer_resource`.
                commands
                    .entity(layer_entity)
                    .remove::<(MvtLayer, LayerResources)>()
                    .insert(layer.clone());
                continue;
            }

            // Sync updated appearances to the source's layers for newly loaded
            // tiles, and to the tiles whose parse is in flight: they are
            // finalized with the appearances taken when the parse was spawned.
            if let Some(layer_res) = layer_res
                && let Ok(mut tile_source) = tile_sources.get_mut(layer_res.source)
                && let Some(updated) =
                    set_layer_appearances(&mut tile_source, &layer_id, &u.appearance)
            {
                #[cfg(feature = "delegated_worker")]
                for mut parse in &mut parsing {
                    for (id, appearances) in &mut parse.appearances {
                        if *id == layer_id {
                            *appearances = Arc::clone(&updated);
                        }
                    }
                }
                #[cfg(not(feature = "delegated_worker"))]
                let _ = updated;
            }
        }

        // Polygons take the update through `UpdatePolygon`.
        let changes_features = matches!(
            u.appearance,
            Appearance::Point(_)
                | Appearance::Heatmap(_)
                | Appearance::Billboard(_)
                | Appearance::Text(_)
                | Appearance::Polyline(_)
        );
        if let Some(ids) = layer_store.get(&layer_id) {
            for id in ids {
                let (mut f, dormant) = match features.get_mut(*id) {
                    Ok(f) => f,
                    Err(_) => continue,
                };
                if dormant && changes_features {
                    emit_dormant_change(&mut commands, *id);
                }

                match &u.appearance {
                    Appearance::Point(_) | Appearance::Heatmap(_) => {
                        if let RenderableFeature::Point {
                            material,
                            transform,
                            render_info,
                            ..
                        } = f.as_mut()
                            && material.update_from_appearance(&u.appearance, transform)
                        {
                            render_info.should_recalculate_height = true;
                        }
                    }
                    Appearance::Billboard(pt) => {
                        if let RenderableFeature::Billboard {
                            material,
                            transform,
                            render_info,
                            ..
                        } = f.as_mut()
                        {
                            material.update(pt, transform);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    Appearance::Scatter(scatter) => {
                        if let RenderableFeature::Scatter {
                            material,
                            render_info,
                            ..
                        } = f.as_mut()
                        {
                            *material = scatter.clone();
                            render_info.should_recalculate_height = true;
                        }
                    }
                    Appearance::Text(pt) => {
                        if let RenderableFeature::Text {
                            material,
                            render_info,
                            ..
                        } = f.as_mut()
                        {
                            material.update(pt);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    Appearance::Polyline(polyline) => {
                        if let RenderableFeature::Polyline {
                            render_info,
                            material,
                            ..
                        } = f.as_mut()
                        {
                            material.update(polyline);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    Appearance::Polygon(polygon) => {
                        if let RenderableFeature::Polygon { .. } = f.as_ref() {
                            commands.spawn(UpdatePolygon {
                                material: polygon.clone(),
                                feature_id: *id,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        commands.entity(e).despawn();
    }
}

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn delete_mvt_layer(
    mut commands: Commands,
    mut layer_store: ResMut<LayerStore>,
    deleted: Query<(Entity, &DeleteMvtLayerMarker)>,
    #[cfg(feature = "delegated_worker")] mut parsing: Query<
        &mut crate::geometry::MvtParseFinalizeContext,
    >,
    layers: Query<(Entity, &MvtLayer, Option<&LayerResources>)>,
    feature_ids: Query<(&FeatureId, &LayerId)>,
    batched_features: Query<&BatchedFeature>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tc: Query<&mut TileCacheManager>,
    mut sources: Query<&mut VectorTileSourceResources>,
    mut source_cache: ResMut<VectorTileSourceCache>,
    mut tile_sources: Query<&mut TileSource>,
) {
    for (e, d) in &deleted {
        layer_store.remove(&d.0);
        #[cfg(feature = "delegated_worker")]
        drop_layer_from_parses(&mut parsing, &d.0);

        for (layer_entity, layer, resource) in &layers {
            if layer.layer_id != d.0 {
                continue;
            }
            if let Some(resource) = resource {
                resource.destroy(
                    layer_entity,
                    &LayerId(layer.layer_id.clone()),
                    &mut commands,
                    &mut qts,
                    &mut tc,
                    &feature_ids,
                    &batched_features,
                    &mut rendered_tiles,
                    &mut sources,
                    &mut source_cache,
                );
                // Remove layer from the source's layers so new tiles won't generate geometry for it
                if let Ok(mut tile_source) = tile_sources.get_mut(resource.source) {
                    retain_layers_except(&mut tile_source, &d.0);
                }
            }
            commands.entity(layer_entity).despawn();
        }

        commands.entity(e).despawn();
    }
}

#[cfg(all(test, feature = "delegated_worker"))]
mod test {
    use bevy_app::{App, Update};
    use bevy_ecs::schedule::IntoScheduleConfigs;
    use navara_component::OrderByDistance;
    use navara_feature_component::polygon::PolygonMarker;
    use navara_feature_component::polyline::PolylineMarker;
    use navara_material::{PolygonMaterial, PolylineMaterial};

    use super::*;
    use crate::geometry::MvtParseFinalizeContext;

    const OLD: u32 = 0x0000ff;
    const NEW: u32 = 0x00ff00;

    fn polyline(color: u32) -> Appearance {
        Appearance::Polyline(PolylineMaterial {
            color,
            ..Default::default()
        })
    }

    fn polygon(color: u32) -> Appearance {
        Appearance::Polygon(PolygonMaterial {
            color,
            ..Default::default()
        })
    }

    /// An update must reach the features of the tiles still being built: those
    /// whose tessellation runs in a worker task (not in the `LayerStore` yet)
    /// and those of a tile whose parse is in flight (finalized from the
    /// appearances the parse holds).
    #[test]
    fn update_reaches_features_whose_worker_task_is_in_flight() {
        let mut app = App::new();
        app.init_resource::<LayerStore>();
        // Read when an update changes the layer's tile depth (a rebuild).
        app.init_resource::<navara_source::SourceStore>();
        app.init_resource::<navara_vector_tile::VectorTileSourceCache>();
        app.add_systems(Update, update_mvt_layer);

        let world = app.world_mut();
        let task = world.spawn_empty().id();
        let batched_polyline = world
            .spawn((
                PolylineMarker,
                LayerId("layer".to_string()),
                FeatureId::default(),
                PolylineMaterial {
                    color: OLD,
                    ..Default::default()
                },
                BatchedFeature {
                    construct_polygon_feature: None,
                    construct_polyline_feature: Some(task),
                    default_active: false,
                },
            ))
            .id();
        let batched_polygon = world
            .spawn((
                PolygonMarker,
                LayerId("layer".to_string()),
                FeatureId::default(),
                PolygonMaterial {
                    color: OLD,
                    ..Default::default()
                },
                BatchedFeature {
                    construct_polygon_feature: Some(task),
                    construct_polyline_feature: None,
                    default_active: false,
                },
            ))
            .id();
        let layer_appearances = Arc::new(vec![polyline(OLD), polygon(OLD)]);
        let other_appearances = Arc::new(vec![polyline(OLD)]);
        let source = world
            .spawn(TileSource(Box::new(MvtSource {
                url: String::new(),
                layers: vec![
                    OwnedMatchedLayerInfo {
                        layer_id: "layer".to_string(),
                        appearances: Arc::clone(&layer_appearances),
                        limit_layers: None,
                    },
                    OwnedMatchedLayerInfo {
                        layer_id: "other".to_string(),
                        appearances: Arc::clone(&other_appearances),
                        limit_layers: None,
                    },
                ],
                max_zoom: 14,
            })))
            .id();
        let quadtree = world.spawn_empty().id();
        let tile_cache_manager = world.spawn_empty().id();
        world.spawn((
            MvtLayer {
                layer_id: "layer".to_string(),
                source_id: None,
                source_layers: None,
                appearances: vec![polyline(OLD), polygon(OLD)],
                crs: None,
            },
            LayerResources {
                layer_id: "layer".to_string(),
                source,
                quadtree,
                tile_cache_manager,
            },
        ));
        let rendered_tile = world.spawn_empty().id();
        let parse = world
            .spawn(MvtParseFinalizeContext {
                rendered_tile,
                tile_handle: 0,
                tile_extent: None,
                order: OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                appearances: vec![
                    ("layer".to_string(), layer_appearances),
                    ("other".to_string(), other_appearances),
                ],
                pbf_handle: 0,
                shared_pbf: false,
            })
            .id();
        world.spawn(UpdateMvtLayerMarker {
            layer_id: "layer".to_string(),
            appearance: polyline(NEW),
        });
        world.spawn(UpdateMvtLayerMarker {
            layer_id: "layer".to_string(),
            appearance: polygon(NEW),
        });

        app.update();

        let world = app.world_mut();
        let mut tile_source = world.get_mut::<TileSource>(source).unwrap();
        let source_appearances =
            Arc::clone(&tile_source.downcast_mut::<MvtSource>().unwrap().layers[0].appearances);
        assert_eq!(*source_appearances, vec![polyline(NEW), polygon(NEW)]);
        let world = app.world();
        assert_eq!(
            world
                .get::<PolylineMaterial>(batched_polyline)
                .unwrap()
                .color,
            NEW
        );
        assert_eq!(
            world.get::<PolygonMaterial>(batched_polygon).unwrap().color,
            NEW
        );
        let appearances = &world
            .get::<MvtParseFinalizeContext>(parse)
            .unwrap()
            .appearances;
        // The parse takes the source's updated appearances, not a copy.
        assert!(Arc::ptr_eq(&appearances[0].1, &source_appearances));
        assert_eq!(*appearances[1].1, vec![polyline(OLD)]);
    }

    /// A layer deleted while a tile parses gets no features of it once the
    /// parse is done; the other layers of the tile keep theirs.
    #[test]
    fn delete_drops_the_layer_from_the_parses_in_flight() {
        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<navara_vector_tile::VectorTileSourceCache>();
        app.add_systems(Update, delete_mvt_layer);

        let world = app.world_mut();
        let rendered_tile = world.spawn_empty().id();
        let parse = world
            .spawn(MvtParseFinalizeContext {
                rendered_tile,
                tile_handle: 0,
                tile_extent: None,
                order: OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                appearances: vec![
                    ("layer".to_string(), Arc::new(vec![polyline(OLD)])),
                    ("other".to_string(), Arc::new(vec![polyline(OLD)])),
                ],
                pbf_handle: 0,
                shared_pbf: false,
            })
            .id();
        world.spawn(DeleteMvtLayerMarker("layer".to_string()));

        app.update();

        let context = app.world().get::<MvtParseFinalizeContext>(parse).unwrap();
        let layers: Vec<&str> = context
            .appearances
            .iter()
            .map(|(id, _)| id.as_str())
            .collect();
        assert_eq!(layers, ["other"]);
    }

    /// An update that moves a layer to another source takes it out of the
    /// parses in flight, which build the tiles of the source it leaves.
    #[test]
    fn an_update_to_another_source_drops_the_layer_from_the_parses_in_flight() {
        let scatter = |density: f32| {
            Appearance::Scatter(navara_material::ScatterMaterial {
                density,
                ..Default::default()
            })
        };
        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<navara_vector_tile::VectorTileSourceCache>();
        let mut sources = navara_source::SourceStore::new();
        sources.add(
            "s".to_string(),
            navara_source::Source::VectorTile(navara_source::VectorTileSource {
                source_id: "s".to_string(),
                url: "https://example.com/{z}/{x}/{y}.pbf".to_string(),
                min_zoom: 0,
                max_zoom: 14,
                overscaled_max_zoom: 20,
                max_sse: 2.,
                dynamic_sse_scale: None,
                crs: None,
            }),
        );
        app.insert_resource(sources);
        app.add_systems(Update, (update_mvt_layer, prepare_layer_resource).chain());
        let layer = app
            .world_mut()
            .spawn(MvtLayer {
                layer_id: "layer".to_string(),
                source_id: Some("s".to_string()),
                source_layers: None,
                appearances: vec![scatter(1.)],
                crs: None,
            })
            .id();
        app.update();

        let world = app.world_mut();
        let source = world.get::<LayerResources>(layer).unwrap().source;
        let rendered_tile = world.spawn_empty().id();
        let parse = world
            .spawn(MvtParseFinalizeContext {
                rendered_tile,
                tile_handle: 0,
                tile_extent: None,
                order: OrderByDistance {
                    sse: 0.,
                    distance: 0.,
                },
                appearances: vec![
                    ("layer".to_string(), Arc::new(vec![scatter(1.)])),
                    ("other".to_string(), Arc::new(vec![polyline(OLD)])),
                ],
                pbf_handle: 0,
                shared_pbf: false,
            })
            .id();
        world.spawn(UpdateMvtLayerMarker {
            layer_id: "layer".to_string(),
            appearance: scatter(100_000.),
        });
        app.update();

        let world = app.world();
        assert_ne!(
            world.get::<LayerResources>(layer).unwrap().source,
            source,
            "precondition: the update moved the layer"
        );
        let context = world.get::<MvtParseFinalizeContext>(parse).unwrap();
        let layers: Vec<&str> = context
            .appearances
            .iter()
            .map(|(id, _)| id.as_str())
            .collect();
        assert_eq!(layers, ["other"]);
    }
}

/// A layer update reaches the frontend for a feature of a tile in the
/// retention pool ([`Dormant`]) by waking it for one commit, and leaves the
/// features of tiles in view as they are.
#[cfg(test)]
mod dormant_update_test {
    use super::*;
    use bevy_app::{App, Update};
    use navara_feature_component::{Dormant, DormantAfterCommit};

    const OLD: u32 = 0x0000ff;
    const NEW: u32 = 0x00ff00;

    fn polyline_feature(color: u32) -> RenderableFeature {
        RenderableFeature::Polyline {
            coordinates: navara_math::Vec3::ZERO,
            crs: navara_core::CRS::Geocentric,
            active: true,
            material: navara_material::PolylineMaterial {
                color,
                ..Default::default()
            },
            geometry: Default::default(),
            transform: navara_math::Transform::default(),
            feature_id: Entity::PLACEHOLDER,
            render_info: navara_feature_component::render::PolylineRenderInformation {
                is_rendered: true,
                ..Default::default()
            },
            extent: Default::default(),
            feature_batch_id: 0,
            batch_length: 0,
        }
    }

    fn color(app: &App, feature: Entity) -> u32 {
        match app.world().get::<RenderableFeature>(feature).unwrap() {
            RenderableFeature::Polyline { material, .. } => material.color,
            _ => unreachable!(),
        }
    }

    #[test]
    fn an_update_wakes_only_the_dormant_features_for_the_commit() {
        let mut app = App::new();
        app.init_resource::<LayerStore>();
        // Read when an update changes the layer's tile depth (a rebuild).
        app.init_resource::<navara_source::SourceStore>();
        app.init_resource::<navara_vector_tile::VectorTileSourceCache>();
        app.add_systems(Update, update_mvt_layer);

        let world = app.world_mut();
        let awake = world.spawn(polyline_feature(OLD)).id();
        let dormant = world.spawn((polyline_feature(OLD), Dormant)).id();
        let mut layer_store = world.resource_mut::<LayerStore>();
        layer_store.add("layer".to_string(), awake);
        layer_store.add("layer".to_string(), dormant);
        world.spawn(UpdateMvtLayerMarker {
            layer_id: "layer".to_string(),
            appearance: Appearance::Polyline(navara_material::PolylineMaterial {
                color: NEW,
                ..Default::default()
            }),
        });

        app.update();

        assert_eq!((color(&app, awake), color(&app, dormant)), (NEW, NEW));
        let awake = app.world().entity(awake);
        assert!(!awake.contains::<Dormant>() && !awake.contains::<DormantAfterCommit>());
        let dormant = app.world().entity(dormant);
        assert!(!dormant.contains::<Dormant>() && dormant.contains::<DormantAfterCommit>());
    }
}
