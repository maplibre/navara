use bevy_ecs::{
    change_detection::{DetectChanges, DetectChangesMut},
    entity::Entity,
    query::{Added, Changed, Has, Or, Without},
    system::{Commands, Query, Res, ResMut},
    world::Ref,
};

use navara_component::{Deleted, Priority};

use navara_feature_component::{
    Dormant,
    batch::{BatchTable, BatchedFeature, UntransferredFeatureMaterials},
    emit_dormant_change,
    id::FeatureId,
    polygon::UpdatePolygon,
    render::RenderableFeature,
};

use navara_tile_component::VectorTileQuadtree;
use navara_vector_tile::{
    LayerResources, RenderedTile, TileCacheManager, TileSource, VectorTileFeatureMarker,
    VectorTileSourceCache, VectorTileSourceResources,
};

use navara_buffer_store::BufferStore;

use navara_layer::{
    DeleteGeoJsonLayerMarker, GeoJsonLayer, LayerId, LayerStore, UpdateGeoJsonLayerMarker,
};
use navara_material::Appearance;

use navara_layer::GeoJsonLayerDataRequesterMarker;
use navara_source::{GeoJsonData, Source, SourceStore};

use navara_data_requester::{DataRequester, DataRequesterExtension, DataRequesterStatus};
use navara_parser::geojson::GeoJson;

use crate::geometry;
use crate::tile::source::GeoJsonTileSource;

#[allow(clippy::type_complexity)]
pub fn construct_feature(
    mut commands: Commands,
    mut batch_table_res: ResMut<BatchTable>,
    mut buf: ResMut<BufferStore>,
    source_store: Res<SourceStore>,
    geojson_layers: Query<&GeoJsonLayer, Or<(Added<GeoJsonLayer>, Changed<GeoJsonLayer>)>>,
) {
    for layer in &geojson_layers {
        // Read the inline GeoJSON live from the referenced source. A URL source
        // is skipped here until `parse_geojson` writes the fetched document back
        // onto the source (which retriggers this system).
        if let Some(source_id) = layer.source_id.as_deref()
            && let Some(Source::GeoJson(s)) = source_store.get(source_id)
            && let Some(GeoJsonData::GeoJson(geo_data)) = &s.data
        {
            geometry::construct_geometry(
                &mut commands,
                &mut batch_table_res,
                &mut buf,
                geo_data,
                &layer.appearances,
                layer.layer_id.as_str(),
                s.line_metrics,
            );
        }
    }
}

pub fn update_geo_json_layer(
    mut commands: Commands,
    layer_store: Res<LayerStore>,
    updated: Query<(Entity, Ref<UpdateGeoJsonLayerMarker>)>,
    mut features: Query<(&mut RenderableFeature, Has<Dormant>)>,
    mut untransferred: UntransferredFeatureMaterials,
    mut layers: Query<(&mut GeoJsonLayer, Option<&LayerResources>)>,
    mut tile_sources: Query<&mut TileSource>,
) {
    for (e, u) in &updated {
        let layer_id = u.layer_id.clone();
        // The features built or transferred on a later frame take this
        // appearance, so the retries below need not repeat it.
        if u.is_added() {
            untransferred.update(&layer_id, &u.appearance);
            for (mut layer, _) in &mut layers {
                if layer.layer_id == layer_id {
                    // Features not built yet (the fetch is in flight) are
                    // built from these. Changing them must not rebuild the
                    // features already built.
                    for appearance in &mut layer.bypass_change_detection().appearances {
                        appearance.set(&u.appearance);
                    }
                }
            }
        }
        let mut all_rendered = true;
        if let Some(ids) = layer_store.get(&layer_id) {
            for id in ids {
                let (mut f, dormant) = match features.get_mut(*id) {
                    Ok(f) => f,
                    Err(_) => continue,
                };

                if !f.is_rendered() {
                    all_rendered = false;
                    continue;
                }
                // Polygons take the update through `UpdatePolygon`.
                if dormant && !matches!(*f, RenderableFeature::Polygon { .. }) {
                    emit_dormant_change(&mut commands, *id);
                }

                match &mut *f {
                    RenderableFeature::Billboard {
                        material,
                        transform,
                        render_info,
                        ..
                    } => {
                        if let Appearance::Billboard(mat) = &u.appearance {
                            material.update(mat, transform);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    RenderableFeature::Text {
                        material,
                        render_info,
                        ..
                    } => {
                        if let Appearance::Text(mat) = &u.appearance {
                            material.update(mat);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    RenderableFeature::Point {
                        material,
                        transform,
                        render_info,
                        ..
                    } => {
                        if let Appearance::Point(mat) = &u.appearance {
                            material.update(mat, transform);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    RenderableFeature::Polyline {
                        material,
                        render_info,
                        ..
                    } => {
                        if let Appearance::Polyline(mat) = &u.appearance {
                            material.update(mat);
                            render_info.should_recalculate_height = true;
                        }
                    }
                    RenderableFeature::Polygon { .. } => {
                        if let Appearance::Polygon(mat) = &u.appearance {
                            commands.spawn(UpdatePolygon {
                                material: mat.clone(),
                                feature_id: *id,
                            });
                        }
                    }
                    _ => (),
                }
            }
        }
        // Sync appearances to GeoJsonTileSource for tiled layers
        for (layer, layer_res) in &layers {
            if layer.layer_id != layer_id {
                continue;
            }
            if let Some(layer_res) = layer_res
                && let Ok(mut tile_source) = tile_sources.get_mut(layer_res.source)
                && let Some(geojson_source) = tile_source.downcast_mut::<GeoJsonTileSource>()
            {
                for appearance in geojson_source.appearances.iter_mut() {
                    appearance.set(&u.appearance);
                }
            }
        }

        // Only despawn the update marker when all features have been rendered,
        // so unrendered features can be retried next frame.
        if all_rendered {
            commands.entity(e).despawn();
        }
    }
}

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
pub fn delete_geo_json_layer(
    mut commands: Commands,
    mut layer_store: ResMut<LayerStore>,
    deleted: Query<(Entity, &DeleteGeoJsonLayerMarker)>,
    layers: Query<(Entity, &GeoJsonLayer, Option<&LayerResources>)>,
    batched_features: Query<
        (Entity, &LayerId, &BatchedFeature),
        (Without<RenderableFeature>, Without<VectorTileFeatureMarker>),
    >,
    // For tiled layer cleanup (passed to LayerResources::destroy):
    feature_ids: Query<(&FeatureId, &LayerId)>,
    all_batched_features: Query<&BatchedFeature>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    mut qts: Query<&mut VectorTileQuadtree>,
    tc: Query<&TileCacheManager>,
    mut sources: Query<&mut VectorTileSourceResources>,
    mut source_cache: ResMut<VectorTileSourceCache>,
) {
    for (e, d) in &deleted {
        layer_store.remove(&d.0);

        for (layer_entity, layer, resource) in &layers {
            if layer.layer_id != d.0 {
                continue;
            }

            if let Some(resource) = resource {
                // Tiled path: delegate to LayerResources::destroy()
                resource.destroy(
                    layer_entity,
                    &LayerId(layer.layer_id.clone()),
                    &mut commands,
                    &mut qts,
                    &tc,
                    &feature_ids,
                    &all_batched_features,
                    &mut rendered_tiles,
                    &mut sources,
                    &mut source_cache,
                );
            }

            // Clean up direct-path BatchedFeature entities regardless of the
            // tiled path: points/billboards/texts (and non-clamped
            // polylines/polygons) always go through the direct path even when
            // the layer is tiled, so they are invisible to
            // LayerResources::destroy(). The query excludes
            // VectorTileFeatureMarker so tile-derived batches are not
            // processed twice.
            for (entity, l_id, batched) in batched_features.iter() {
                if l_id.0 == d.0 {
                    batched.despawn_recursively(&mut commands);
                    commands.entity(entity).insert(Deleted);
                }
            }
            commands.entity(layer_entity).despawn();
        }

        commands.entity(e).despawn();
    }
}

#[allow(clippy::type_complexity)]
pub fn request_geojson(
    mut commands: Commands,
    mut buf: ResMut<BufferStore>,
    source_store: Res<SourceStore>,
    geojson_layers: Query<(Entity, &GeoJsonLayer), Added<GeoJsonLayer>>,
) {
    for (e, l) in &geojson_layers {
        // Only URL sources need fetching; inline GeoJSON is read directly.
        if let Some(source_id) = l.source_id.as_deref()
            && let Some(Source::GeoJson(s)) = source_store.get(source_id)
            && let Some(GeoJsonData::Url(url)) = &s.data
        {
            commands.spawn((
                GeoJsonLayerDataRequesterMarker(e),
                Priority::Medium,
                DataRequester::from_store(url.clone(), &mut buf, DataRequesterExtension::GeoJson),
            ));
        }
    }
}

#[allow(clippy::type_complexity)]
pub fn parse_geojson(
    mut commands: Commands,
    mut buf: ResMut<BufferStore>,
    mut source_store: ResMut<SourceStore>,
    requesters: Query<
        (Entity, &GeoJsonLayerDataRequesterMarker, &DataRequester),
        (Changed<DataRequester>, Without<Deleted>),
    >,
    mut layers: Query<&mut GeoJsonLayer>,
) {
    for (e, marker, req) in &requesters {
        if !matches!(req.status, DataRequesterStatus::Pending) {
            commands.entity(e).despawn();
        }

        if !matches!(req.status, DataRequesterStatus::Success) {
            continue;
        }

        let geojson = buf.remove_u8(&req.handle).unwrap();
        let Ok(geojson) = GeoJson::from_reader(geojson.as_slice()) else {
            continue;
        };

        // Cache the parsed document on the source so it (and any layer sharing
        // the source) reads it live, then mark the layer changed to retrigger
        // the chained `construct_feature` / `setup_tiled_geojson` this frame.
        if let Ok(mut l) = layers.get_mut(marker.0)
            && let Some(source_id) = l.source_id.clone()
        {
            source_store.set_geojson_data(&source_id, geojson);
            l.set_changed();
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use bevy_app::{App, Update};
    use navara_vector_tile::VectorTileFeatureMarker;

    fn make_layer(layer_id: &str) -> GeoJsonLayer {
        GeoJsonLayer {
            layer_id: layer_id.to_string(),
            source_id: None,
            appearances: vec![],
            crs: None,
            dynamic_sse_scale: None,
        }
    }

    // Points/billboards/texts always render through the direct (non-tiled)
    // path even when the layer is tiled because of clamp-to-ground
    // polylines/polygons. Deleting such a layer must mark those direct-path
    // batches Deleted too, not only the tile-derived ones.
    #[test]
    fn delete_tiled_layer_cleans_up_direct_path_features() {
        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<VectorTileSourceCache>();
        app.add_systems(Update, delete_geo_json_layer);

        let world = app.world_mut();
        let source = world.spawn_empty().id();
        let quadtree = world.spawn_empty().id();
        let tile_cache_manager = world.spawn_empty().id();

        world.spawn((
            make_layer("layer"),
            LayerResources {
                layer_id: "layer".to_string(),
                source,
                quadtree,
                tile_cache_manager,
            },
        ));

        let direct_feature = world
            .spawn((
                LayerId("layer".to_string()),
                BatchedFeature {
                    construct_polygon_feature: None,
                    construct_polyline_feature: None,
                    default_active: true,
                },
            ))
            .id();

        // Tile-derived batches are cleaned up by LayerResources::destroy();
        // the direct-path sweep must not touch them.
        let tiled_feature = world
            .spawn((
                LayerId("layer".to_string()),
                BatchedFeature {
                    construct_polygon_feature: None,
                    construct_polyline_feature: None,
                    default_active: false,
                },
                VectorTileFeatureMarker,
            ))
            .id();

        world.spawn(DeleteGeoJsonLayerMarker("layer".to_string()));

        app.update();

        assert!(
            app.world().entity(direct_feature).contains::<Deleted>(),
            "direct-path feature must be marked Deleted when a tiled layer is removed"
        );
        assert!(
            !app.world().entity(tiled_feature).contains::<Deleted>(),
            "tile-derived feature is owned by LayerResources::destroy() and must not be double-processed"
        );
    }

    const OLD: u32 = 0x0000ff;
    const NEW: u32 = 0x00ff00;

    fn polyline(color: u32) -> navara_material::PolylineMaterial {
        navara_material::PolylineMaterial {
            color,
            clamp_to_ground: false,
            ..Default::default()
        }
    }

    /// A feature not transferred to a `RenderableFeature` yet is not in the
    /// `LayerStore`; it is transferred with its `BatchedFeature`'s material,
    /// on a later frame (a polyline or polygon waits for its tessellation in a
    /// worker task) or on the next frame (a text built in this frame).
    #[test]
    fn update_reaches_features_whose_worker_task_is_in_flight() {
        use navara_feature_component::polygon::PolygonMarker;
        use navara_feature_component::polyline::PolylineMarker;
        use navara_feature_component::text::TextMarker;
        use navara_material::{PolygonMaterial, PolylineMaterial, TextMaterial};

        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.add_systems(Update, update_geo_json_layer);

        let world = app.world_mut();
        world.spawn(make_layer("layer"));
        let task = world.spawn_empty().id();
        let batched_polyline = |world: &mut bevy_ecs::world::World, layer: &str| {
            world
                .spawn((
                    PolylineMarker,
                    LayerId(layer.to_string()),
                    FeatureId::default(),
                    polyline(OLD),
                    BatchedFeature {
                        construct_polygon_feature: None,
                        construct_polyline_feature: Some(task),
                        default_active: true,
                    },
                ))
                .id()
        };
        let polyline_entity = batched_polyline(world, "layer");
        let other_layer = batched_polyline(world, "other");
        let polygon = world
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
                    default_active: true,
                },
            ))
            .id();
        let text = world
            .spawn((
                TextMarker,
                LayerId("layer".to_string()),
                FeatureId::default(),
                TextMaterial {
                    color: OLD,
                    ..Default::default()
                },
                BatchedFeature::default(),
            ))
            .id();
        world.spawn(UpdateGeoJsonLayerMarker {
            layer_id: "layer".to_string(),
            appearance: Appearance::Polyline(polyline(NEW)),
        });
        world.spawn(UpdateGeoJsonLayerMarker {
            layer_id: "layer".to_string(),
            appearance: Appearance::Polygon(PolygonMaterial {
                color: NEW,
                ..Default::default()
            }),
        });
        world.spawn(UpdateGeoJsonLayerMarker {
            layer_id: "layer".to_string(),
            appearance: Appearance::Text(TextMaterial {
                color: NEW,
                ..Default::default()
            }),
        });

        app.update();

        let world = app.world();
        let color = |e| world.get::<PolylineMaterial>(e).unwrap().color;
        assert_eq!(color(polyline_entity), NEW);
        assert_eq!(color(other_layer), OLD);
        assert_eq!(world.get::<PolygonMaterial>(polygon).unwrap().color, NEW);
        assert_eq!(world.get::<TextMaterial>(text).unwrap().color, NEW);
    }

    /// An update made while the layer's GeoJSON is being fetched reaches the
    /// features built once the fetch lands.
    #[test]
    fn update_reaches_features_built_after_the_fetch() {
        use bevy_ecs::schedule::IntoScheduleConfigs;
        use navara_material::PolylineMaterial;
        use navara_source::GeoJsonSource;

        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<SourceStore>();
        app.init_resource::<BatchTable>();
        app.init_resource::<BufferStore>();
        app.add_systems(Update, (construct_feature, update_geo_json_layer).chain());

        let world = app.world_mut();
        world.resource_mut::<SourceStore>().add(
            "source".to_string(),
            Source::GeoJson(GeoJsonSource {
                source_id: "source".to_string(),
                data: Some(GeoJsonData::Url(
                    "https://example.com/a.geojson".to_string(),
                )),
                crs: None,
                tiled: false,
                line_metrics: false,
                max_zoom: 18,
                buffer: None,
            }),
        );
        let layer = world
            .spawn(GeoJsonLayer {
                source_id: Some("source".to_string()),
                appearances: vec![Appearance::Polyline(polyline(OLD))],
                ..make_layer("layer")
            })
            .id();
        world.spawn(UpdateGeoJsonLayerMarker {
            layer_id: "layer".to_string(),
            appearance: Appearance::Polyline(polyline(NEW)),
        });
        app.update();

        // The fetch lands: `parse_geojson` writes the document to the source
        // and marks the layer changed.
        let geojson = GeoJson::from_reader(
            br#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"LineString","coordinates":[[0,0],[1,1]]}}]}"#
                .as_slice(),
        )
        .unwrap();
        let world = app.world_mut();
        world
            .resource_mut::<SourceStore>()
            .set_geojson_data("source", geojson);
        world.get_mut::<GeoJsonLayer>(layer).unwrap().set_changed();
        app.update();

        let world = app.world_mut();
        let colors: Vec<u32> = world
            .query_filtered::<&PolylineMaterial, bevy_ecs::query::With<BatchedFeature>>()
            .iter(world)
            .map(|m| m.color)
            .collect();
        assert_eq!(colors, vec![NEW]);
    }

    #[test]
    fn delete_non_tiled_layer_cleans_up_direct_path_features() {
        let mut app = App::new();
        app.init_resource::<LayerStore>();
        app.init_resource::<VectorTileSourceCache>();
        app.add_systems(Update, delete_geo_json_layer);

        let world = app.world_mut();
        world.spawn(make_layer("layer"));

        let direct_feature = world
            .spawn((
                LayerId("layer".to_string()),
                BatchedFeature {
                    construct_polygon_feature: None,
                    construct_polyline_feature: None,
                    default_active: true,
                },
            ))
            .id();

        world.spawn(DeleteGeoJsonLayerMarker("layer".to_string()));

        app.update();

        assert!(
            app.world().entity(direct_feature).contains::<Deleted>(),
            "direct-path feature must be marked Deleted when a non-tiled layer is removed"
        );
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

    fn test_layer() -> GeoJsonLayer {
        GeoJsonLayer {
            layer_id: "layer".to_string(),
            source_id: None,
            appearances: vec![],
            crs: None,
            dynamic_sse_scale: None,
        }
    }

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
        app.add_systems(Update, update_geo_json_layer);

        let world = app.world_mut();
        world.spawn(test_layer());
        let awake = world.spawn(polyline_feature(OLD)).id();
        let dormant = world.spawn((polyline_feature(OLD), Dormant)).id();
        let mut layer_store = world.resource_mut::<LayerStore>();
        layer_store.add("layer".to_string(), awake);
        layer_store.add("layer".to_string(), dormant);
        world.spawn(UpdateGeoJsonLayerMarker {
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
