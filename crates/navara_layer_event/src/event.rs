use bevy_ecs::prelude::*;

use navara_layer::{
    DeleteB3dmLayerMarker, DeleteCesium3dTilesLayerMarker, DeleteGeoJsonLayerMarker,
    DeleteMvtLayerMarker, DeletePntsLayerMarker, DeleteRasterTileLayerMarker,
    DeleteTerrainLayerMarker, LayerDescStore, LayerDescription, LayerId, UpdateB3dmLayerMarker,
    UpdateCesium3dTilesLayerMarker, UpdateGeoJsonLayerMarker, UpdateMvtLayerMarker,
    UpdatePntsLayerMarker, UpdateRasterTileLayerMarker, UpdateTerrainLayerMarker,
};
use navara_material::{Appearance, ElevationHeatmapConfig, HillshadeConfig, TerrainMaterial};

#[derive(Debug, Clone, PartialEq, Message)]
pub struct AddLayerEvent {
    pub desc: LayerDescription,
}

#[derive(Debug, Clone, PartialEq, Message)]
pub struct UpdateLayerEvent {
    pub layer_id: LayerId,
    pub appearance: Appearance,
    pub elevation_heatmap_config: Option<ElevationHeatmapConfig>,
    pub hillshade_config: Option<HillshadeConfig>,
}

/// Terrain-specific update event. `UpdateLayerEvent` carries an `Appearance`,
/// which has no terrain variant, so terrain appearance updates flow through a
/// dedicated event carrying a `TerrainMaterial`. Source changes are handled by
/// rebuilding the layer (see `Core::update_layer`), not this event.
#[derive(Debug, Clone, PartialEq, Message)]
pub struct UpdateTerrainLayerEvent {
    pub layer_id: LayerId,
    pub material: TerrainMaterial,
}

/// The type of a layer's entity, which picks its teardown marker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LayerKind {
    Tiles,
    Terrain,
    GeoJson,
    B3dm,
    Pnts,
    Mvt,
    Cesium3dTiles,
}

impl From<&LayerDescription> for LayerKind {
    fn from(desc: &LayerDescription) -> Self {
        match desc {
            LayerDescription::Tiles(_) => LayerKind::Tiles,
            LayerDescription::Terrain(_) => LayerKind::Terrain,
            LayerDescription::GeoJson(_) => LayerKind::GeoJson,
            LayerDescription::B3dm(_) => LayerKind::B3dm,
            LayerDescription::Pnts(_) => LayerKind::Pnts,
            LayerDescription::Mvt(_) => LayerKind::Mvt,
            LayerDescription::Cesium3dTiles(_) => LayerKind::Cesium3dTiles,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Message)]
pub struct DeleteLayerEvent {
    pub layer_id: LayerId,
    /// Taken from the stored description when the delete was asked for (a
    /// plain delete drops that description at once, `App::delete_layer`),
    /// or, for a terrain deleted after its reset's teardown, from the queued
    /// reload's description.
    pub kind: LayerKind,
    /// True when this delete is the teardown half of a source switch
    /// (`App::reset_layer`), i.e. a re-add is queued in [`LayerReloadQueue`].
    /// Consumers that treat "no layers left" as a permanent removal (e.g. the
    /// terrain tiling-scheme fallback) use this to skip that on a transient reset.
    pub reset: bool,
}

/// Generic "this layer's entity is alive" tag, added to every layer entity by
/// [`process_add_events`]. It exists continuously from the layer's add until a
/// per-crate delete system despawns the entity, so — unlike a teardown marker
/// that is spawned late and cleared within a frame — its presence/absence is a
/// deterministic, un-missable signal that [`flush_layer_reloads`] uses to detect
/// when a reset's teardown has completed.
#[derive(Debug, Clone, PartialEq, Component)]
pub struct LiveLayer(pub String);

/// A layer scheduled to be reset: torn down and re-added with `desc` once its
/// teardown finishes. Pushed by `App::reset_layer` when a referenced source
/// changes (see the source `update` flow).
#[derive(Debug, Clone, PartialEq)]
pub struct PendingReload {
    pub layer_id: String,
    pub desc: LayerDescription,
    /// Set once this layer's entity is known to exist: its teardown marker was
    /// spawned, or its [`LiveLayer`] tag was observed. The re-add waits for it,
    /// so a reset queued before the layer entity spawned is not re-added before
    /// that entity is torn down.
    pub seen_alive: bool,
    /// The layer's order index captured before teardown, restored on re-add so
    /// `get_layer_index`, and the render order of a tiles layer that derives
    /// from it, stay stable across a source update (teardown otherwise drops
    /// the index and the re-add would assign a fresh, higher one).
    pub order: Option<usize>,
}

/// Queue of layers waiting to be re-added after teardown, drained by
/// [`flush_layer_reloads`].
#[derive(Resource, Debug, Default)]
pub struct LayerReloadQueue {
    pub pending: Vec<PendingReload>,
}

pub fn process_add_events(mut commands: Commands, mut events: MessageReader<AddLayerEvent>) {
    for AddLayerEvent { desc } in events.read() {
        // Tag every layer entity with a `LiveLayer` so `flush_layer_reloads` can
        // tell when a reset's old entity has been torn down.
        match desc {
            LayerDescription::Tiles(t) => {
                commands.spawn((*t.clone(), LiveLayer(t.layer_id.clone())));
            }
            LayerDescription::Terrain(t) => {
                commands.spawn((*t.clone(), LiveLayer(t.layer_id.clone())));
            }
            LayerDescription::GeoJson(t) => {
                commands.spawn((*t.clone(), LiveLayer(t.layer_id.clone())));
            }
            LayerDescription::B3dm(t) => {
                commands.spawn((*t.clone(), LiveLayer(t.layer_id.clone())));
            }
            LayerDescription::Pnts(t) => {
                commands.spawn((t.clone(), LiveLayer(t.layer_id.clone())));
            }
            LayerDescription::Mvt(t) => {
                commands.spawn((t.clone(), LiveLayer(t.layer_id.clone())));
            }
            LayerDescription::Cesium3dTiles(t) => {
                commands.spawn((t.clone(), LiveLayer(t.layer_id.clone())));
            }
        }
    }
}

pub fn process_update_events(
    mut commands: Commands,
    layer_desc_store: ResMut<LayerDescStore>,
    mut events: MessageReader<UpdateLayerEvent>,
) {
    for ev in events.read() {
        let layer_desc = match layer_desc_store.get(&ev.layer_id.0) {
            Some(l) => l,
            None => continue,
        };
        match layer_desc {
            LayerDescription::GeoJson(_) => {
                commands.spawn(UpdateGeoJsonLayerMarker {
                    appearance: ev.appearance.clone(),
                    layer_id: ev.layer_id.0.clone(),
                });
            }
            LayerDescription::B3dm(_) => {
                if let Appearance::Model(mat) = &ev.appearance {
                    commands.spawn(UpdateB3dmLayerMarker {
                        material: mat.clone(),
                        layer_id: ev.layer_id.0.clone(),
                    });
                }
            }
            LayerDescription::Pnts(_) => {
                if let Appearance::Model(mat) = &ev.appearance {
                    commands.spawn(UpdatePntsLayerMarker {
                        material: mat.clone(),
                        layer_id: ev.layer_id.0.clone(),
                    });
                }
            }
            LayerDescription::Cesium3dTiles(_) => {
                if let Appearance::Model(mat) = &ev.appearance {
                    commands.spawn(UpdateCesium3dTilesLayerMarker {
                        material: mat.clone(),
                        layer_id: ev.layer_id.0.clone(),
                    });
                }
            }
            LayerDescription::Mvt(_) => {
                commands.spawn(UpdateMvtLayerMarker {
                    appearance: ev.appearance.clone(),
                    layer_id: ev.layer_id.0.clone(),
                });
            }
            LayerDescription::Tiles(_) => {
                commands.spawn(UpdateRasterTileLayerMarker {
                    appearance: ev.appearance.clone(),
                    layer_id: ev.layer_id.0.clone(),
                    elevation_heatmap_config: ev.elevation_heatmap_config.clone(),
                    hillshade_config: ev.hillshade_config.clone(),
                });
            }
            _ => {}
        }
    }
}

pub fn process_update_terrain_events(
    mut commands: Commands,
    mut events: MessageReader<UpdateTerrainLayerEvent>,
) {
    for ev in events.read() {
        commands.spawn(UpdateTerrainLayerMarker {
            layer_id: ev.layer_id.0.clone(),
            material: ev.material.clone(),
        });
    }
}

/// Runs after [`process_add_events`] (with a sync point between), so the
/// layer entities a delete marker names have spawned when the marker does.
pub fn process_delete_events(
    mut commands: Commands,
    mut layer_desc_store: ResMut<LayerDescStore>,
    mut reload_queue: ResMut<LayerReloadQueue>,
    mut events: MessageReader<DeleteLayerEvent>,
) {
    // One teardown per layer and frame; a delete in the task of a reset makes
    // it permanent.
    let mut teardowns: Vec<(&LayerId, LayerKind, bool)> = vec![];
    for event in events.read() {
        match teardowns.iter_mut().find(|(id, ..)| **id == event.layer_id) {
            Some((_, _, reset)) => *reset &= event.reset,
            None => teardowns.push((&event.layer_id, event.kind, event.reset)),
        }
    }
    for (layer_id, kind, reset) in teardowns {
        // The marker spawned below tears down the layer's entity, which exists
        // by now, so its reset may re-add once no `LiveLayer` is left.
        if let Some(reload) = reload_queue
            .pending
            .iter_mut()
            .find(|reload| reload.layer_id == layer_id.0)
        {
            reload.seen_alive = true;
        }
        let id = layer_id.0.clone();
        match kind {
            LayerKind::GeoJson => {
                commands.spawn(DeleteGeoJsonLayerMarker(id));
            }
            LayerKind::B3dm => {
                commands.spawn(DeleteB3dmLayerMarker(id));
            }
            LayerKind::Pnts => {
                commands.spawn(DeletePntsLayerMarker(id));
            }
            LayerKind::Cesium3dTiles => {
                commands.spawn(DeleteCesium3dTilesLayerMarker(id));
            }
            LayerKind::Mvt => {
                commands.spawn(DeleteMvtLayerMarker(id));
            }
            LayerKind::Tiles => {
                commands.spawn(DeleteRasterTileLayerMarker(id));
            }
            LayerKind::Terrain => {
                commands.spawn(DeleteTerrainLayerMarker {
                    layer_id: id,
                    reset,
                });
            }
        };
        // A reset's teardown drops the description until `flush_layer_reloads`
        // stores it again; a plain delete has dropped it already.
        layer_desc_store.delete(&layer_id.0);
    }
}

/// Re-adds layers queued for reset once their teardown has completed.
///
/// A reset (source `update`) tears a layer down and re-adds it with the same
/// `layer_id`. The re-add must wait until teardown finishes: per-crate delete
/// systems match layer entities by `layer_id`, so a same-frame re-add could be
/// despawned by the still-pending teardown.
///
/// The teardown signal is the layer entity's [`LiveLayer`] tag, which exists
/// continuously from add until the per-crate delete system despawns the entity.
/// A queued reload re-adds once its entity is known to have existed
/// ([`PendingReload::seen_alive`]) and no `LiveLayer` of it is left.
/// [`process_delete_events`] records that when it spawns the teardown marker,
/// after [`process_add_events`] spawned the entity, so the re-add depends
/// neither on where the per-crate delete system runs nor on the reset arriving
/// after the layer spawned.
pub fn flush_layer_reloads(
    mut queue: ResMut<LayerReloadQueue>,
    mut layer_desc_store: ResMut<LayerDescStore>,
    live: Query<&LiveLayer>,
    mut add_events: MessageWriter<AddLayerEvent>,
) {
    if queue.pending.is_empty() {
        return;
    }

    // Layer ids whose entity is currently alive.
    let alive: std::collections::HashSet<&str> = live.iter().map(|l| l.0.as_str()).collect();

    let mut ready: Vec<PendingReload> = Vec::new();
    queue.pending.retain_mut(|reload| {
        if alive.contains(reload.layer_id.as_str()) {
            // Old entity still alive: teardown in flight (or not started). Wait.
            reload.seen_alive = true;
            true
        } else if reload.seen_alive {
            // Was alive, now gone: teardown complete, safe to re-add.
            ready.push(reload.clone());
            false
        } else {
            // Haven't seen the entity yet; wait for it to appear first.
            true
        }
    });

    for reload in ready {
        // `process_delete_events` removed the stored description (and its order)
        // on teardown, so re-register it before respawning the layer entity,
        // restoring the captured order so `get_layer_index` stays stable.
        layer_desc_store.add_with_order(reload.layer_id, reload.desc.clone(), reload.order);
        add_events.write(AddLayerEvent { desc: reload.desc });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy_app::{App, Update};
    use navara_component::Order;
    use navara_layer::{LayerDescStore, TilesLayer};

    fn tiles_desc(id: &str) -> LayerDescription {
        LayerDescription::Tiles(Box::new(TilesLayer {
            layer_id: id.to_owned(),
            source_id: Some("s".to_owned()),
            appearance: None,
            elevation_heatmap_config: None,
            hillshade_config: None,
        }))
    }

    fn flush_app() -> App {
        let mut app = App::new();
        app.add_message::<AddLayerEvent>();
        app.init_resource::<LayerReloadQueue>();
        app.init_resource::<LayerDescStore>();
        app.add_systems(Update, flush_layer_reloads);
        app
    }

    fn queue_reload(app: &mut App, layer_id: &str) {
        app.world_mut()
            .resource_mut::<LayerReloadQueue>()
            .pending
            .push(PendingReload {
                layer_id: layer_id.to_owned(),
                desc: tiles_desc(layer_id),
                seen_alive: false,
                order: None,
            });
    }

    #[test]
    fn reload_waits_for_teardown_then_re_adds() {
        let mut app = flush_app();
        queue_reload(&mut app, "L");

        // The layer entity is alive (teardown in flight).
        let entity = app.world_mut().spawn(LiveLayer("L".to_owned())).id();

        // While the layer entity is alive, the reload stays queued.
        app.update();
        {
            let queue = app.world().resource::<LayerReloadQueue>();
            assert_eq!(queue.pending.len(), 1, "reload stays queued while alive");
            assert!(queue.pending[0].seen_alive, "the live layer is observed");
        }
        assert!(
            app.world().resource::<LayerDescStore>().get("L").is_none(),
            "layer is not re-registered while tearing down"
        );

        // Teardown completes: the layer entity is despawned.
        app.world_mut().entity_mut(entity).despawn();

        // Seen alive, now gone -> re-add.
        app.update();
        assert!(
            app.world()
                .resource::<LayerReloadQueue>()
                .pending
                .is_empty(),
            "reload is dropped once re-added"
        );
        assert!(
            app.world().resource::<LayerDescStore>().get("L").is_some(),
            "layer is re-registered after teardown completes"
        );
    }

    #[test]
    fn reload_does_not_fire_before_layer_seen_alive() {
        let mut app = flush_app();
        queue_reload(&mut app, "L");

        // No LiveLayer yet (entity not spawned): must not re-add, so a reset
        // queued before the layer entity exists doesn't fire prematurely.
        app.update();

        let queue = app.world().resource::<LayerReloadQueue>();
        assert_eq!(
            queue.pending.len(),
            1,
            "waits until the layer is seen alive"
        );
        assert!(!queue.pending[0].seen_alive);
        assert!(
            app.world().resource::<LayerDescStore>().get("L").is_none(),
            "layer must not be re-added before its entity is observed"
        );
    }

    /// End-to-end reset cycle with realistic timing: `process_delete_events`
    /// spawns the teardown marker, a stub per-crate consumer (mimicking
    /// `navara_tile::delete_layer`) despawns it a frame later, and
    /// `flush_layer_reloads` re-adds only afterwards. Guards against the re-add
    /// silently never firing (the "layer disappears but never comes back" bug).
    #[test]
    fn reset_cycle_tears_down_then_re_adds() {
        use navara_layer::{DeleteRasterTileLayerMarker, LayerId};

        let mut app = App::new();
        app.add_plugins(crate::LayerPlugin);
        app.init_resource::<LayerDescStore>();
        // The already-rendered layer entity, tagged `LiveLayer` as `process_add_events` would.
        app.world_mut()
            .spawn((tiles_layer_component("L"), LiveLayer("L".to_owned())));
        // Stub teardown consumer: despawn the raster delete marker entity plus the
        // matching layer entity (clearing its `LiveLayer`), like navara_tile.
        app.add_systems(
            Update,
            |mut commands: Commands,
             markers: Query<(Entity, &DeleteRasterTileLayerMarker)>,
             layers: Query<(Entity, &TilesLayer)>| {
                for (marker_entity, marker) in &markers {
                    for (layer_entity, layer) in &layers {
                        if layer.layer_id == marker.0 {
                            commands.entity(layer_entity).despawn();
                        }
                    }
                    commands.entity(marker_entity).despawn();
                }
            },
        );

        // Seed the stored description and emulate `App::reset_layer`.
        app.world_mut()
            .resource_mut::<LayerDescStore>()
            .add("L".to_owned(), tiles_desc("L"));
        app.world_mut().write_message(DeleteLayerEvent {
            layer_id: LayerId("L".to_owned()),
            kind: LayerKind::Tiles,
            reset: true,
        });
        queue_reload(&mut app, "L");

        // Drive several frames to let teardown complete and the reload fire.
        for _ in 0..6 {
            app.update();
        }

        assert!(
            app.world()
                .resource::<LayerReloadQueue>()
                .pending
                .is_empty(),
            "reload must be drained once teardown completes"
        );
        assert!(
            app.world().resource::<LayerDescStore>().get("L").is_some(),
            "layer must be re-registered after the reset cycle"
        );
        let layer_count = app
            .world_mut()
            .query::<&TilesLayer>()
            .iter(app.world())
            .filter(|l| l.layer_id == "L")
            .count();
        assert_eq!(
            layer_count, 1,
            "exactly one layer entity should exist after the reset (old torn down, new re-added)"
        );
    }

    /// Where a layer type's delete system runs: each type places its own.
    #[derive(Debug, Clone, Copy)]
    enum Teardown {
        PreUpdate,
        PostUpdate,
        /// In `Update`, unordered with the layer event systems.
        Update,
        /// In `Update`, after the delete marker spawned and before the flush.
        BeforeFlush,
    }

    const TEARDOWNS: [Teardown; 4] = [
        Teardown::PreUpdate,
        Teardown::PostUpdate,
        Teardown::Update,
        Teardown::BeforeFlush,
    ];

    /// Stub of a per-type delete system, with `navara_tile::delete_layer`'s
    /// rule: each raster delete marker despawns the layer entity of its id
    /// that has an `Order`, or, when none has one, one spawned this frame.
    fn despawn_deleted_tiles_layers(
        mut commands: Commands,
        markers: Query<(Entity, &navara_layer::DeleteRasterTileLayerMarker)>,
        layers: Query<(Entity, &TilesLayer, Option<&Order>)>,
    ) {
        for (marker_entity, marker) in &markers {
            if let Some((layer_entity, _, _)) = layers
                .iter()
                .filter(|(_, layer, _)| layer.layer_id == marker.0)
                .min_by_key(|(_, _, order)| order.is_none())
            {
                commands.entity(layer_entity).despawn();
            }
            commands.entity(marker_entity).despawn();
        }
    }

    fn layer_app(teardown: Teardown) -> App {
        use bevy_app::{PostUpdate, PreUpdate};

        let mut app = App::new();
        app.add_plugins(crate::LayerPlugin);
        app.init_resource::<LayerDescStore>();
        match teardown {
            Teardown::PreUpdate => app.add_systems(PreUpdate, despawn_deleted_tiles_layers),
            Teardown::PostUpdate => app.add_systems(PostUpdate, despawn_deleted_tiles_layers),
            Teardown::Update => app.add_systems(Update, despawn_deleted_tiles_layers),
            Teardown::BeforeFlush => app.add_systems(
                Update,
                despawn_deleted_tiles_layers
                    .after(process_delete_events)
                    .before(flush_layer_reloads),
            ),
        };
        app
    }

    /// `App::add_layer`: store the description and request the spawn.
    fn add_layer(app: &mut App, layer_id: &str) {
        app.world_mut()
            .resource_mut::<LayerDescStore>()
            .add(layer_id.to_owned(), tiles_desc(layer_id));
        app.world_mut().write_message(AddLayerEvent {
            desc: tiles_desc(layer_id),
        });
    }

    /// `App::reset_layer`: request the teardown and queue the re-add.
    fn reset_layer(app: &mut App, layer_id: &str) {
        app.world_mut().write_message(DeleteLayerEvent {
            layer_id: navara_layer::LayerId(layer_id.to_owned()),
            kind: LayerKind::Tiles,
            reset: true,
        });
        queue_reload(app, layer_id);
    }

    /// Exactly one layer entity, its description stored, and an empty reload
    /// queue; otherwise the parts that differ.
    fn re_added(app: &mut App, layer_id: &str) -> Result<(), String> {
        let layers = app
            .world_mut()
            .query::<&TilesLayer>()
            .iter(app.world())
            .filter(|l| l.layer_id == layer_id)
            .count();
        let stored = app
            .world()
            .resource::<LayerDescStore>()
            .get(layer_id)
            .is_some();
        let pending = app.world().resource::<LayerReloadQueue>().pending.len();
        if (layers, stored, pending) == (1, true, 0) {
            Ok(())
        } else {
            Err(format!(
                "{layers} layer entities, description stored: {stored}, {pending} reloads pending"
            ))
        }
    }

    /// Runs `setup` and a few frames on an app per [`Teardown`], and lists
    /// those where the layer was not re-added.
    fn teardowns_not_re_added(setup: impl Fn(&mut App)) -> Vec<String> {
        TEARDOWNS
            .into_iter()
            .filter_map(|teardown| {
                let mut app = layer_app(teardown);
                setup(&mut app);
                for _ in 0..6 {
                    app.update();
                }
                re_added(&mut app, "L")
                    .err()
                    .map(|e| format!("{teardown:?}: {e}"))
            })
            .collect()
    }

    /// A reset queued before its layer spawned (a source update in the same
    /// JS task as the add) re-adds the layer once torn down, wherever the
    /// layer type's delete system runs.
    #[test]
    fn reset_queued_before_spawn_re_adds_once_torn_down() {
        let failed = teardowns_not_re_added(|app| {
            add_layer(app, "L");
            reset_layer(app, "L");
        });
        assert!(failed.is_empty(), "{failed:#?}");
    }

    /// A reset of a layer that is already alive re-adds it once torn down,
    /// wherever the layer type's delete system runs.
    #[test]
    fn reset_of_a_live_layer_re_adds_once_torn_down() {
        let failed = teardowns_not_re_added(|app| {
            add_layer(app, "L");
            app.update();
            reset_layer(app, "L");
        });
        assert!(failed.is_empty(), "{failed:#?}");
    }

    /// Teardowns asked for the same layer in one frame make one marker,
    /// permanent when any of them is a delete; other layers keep theirs.
    #[test]
    fn one_teardown_per_layer_and_frame_permanent_when_any_is_a_delete() {
        use navara_layer::DeleteTerrainLayerMarker;

        let mut app = App::new();
        app.add_plugins(crate::LayerPlugin);
        app.init_resource::<LayerDescStore>();
        for (id, reset) in [("T", true), ("T", false), ("U", true), ("U", true)] {
            app.world_mut().write_message(DeleteLayerEvent {
                layer_id: LayerId(id.to_owned()),
                kind: LayerKind::Terrain,
                reset,
            });
        }
        app.update();

        let mut markers: Vec<_> = app
            .world_mut()
            .query::<&DeleteTerrainLayerMarker>()
            .iter(app.world())
            .map(|m| (m.layer_id.clone(), m.reset))
            .collect();
        markers.sort();
        assert_eq!(
            markers,
            [("T".to_owned(), false), ("U".to_owned(), true)],
            "(layer, reset) per marker"
        );
    }

    fn tiles_layer_component(id: &str) -> TilesLayer {
        TilesLayer {
            layer_id: id.to_owned(),
            source_id: Some("s".to_owned()),
            appearance: None,
            elevation_heatmap_config: None,
            hillshade_config: None,
        }
    }
}
