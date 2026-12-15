//! The app under test: the real `Cesium3dTilesPlugin`, `FeaturePlugin`,
//! `DataRequesterPlugin` and `MemoryPlugin` systems. Only the process edges
//! are mocked: the server answers fetches, and the frontend reads the event
//! store, honours aborts and reports rendered models.

use std::collections::{BTreeMap, BTreeSet};

use bevy_app::App;
use bevy_ecs::prelude::*;
use navara_buffer_store::{
    BufferStore, BufferStoreFailedEvent, BufferStoreLoadedEvent, BufferStorePlugin, BufferType,
    Handle,
};
use navara_camera::{CameraFrustum, CameraMarker};
use navara_component::{Deleted, Rendered};
use navara_data_requester::{DataRequester, DataRequesterPlugin};
use navara_event_store::EventStore;
use navara_feature::FeaturePlugin;
use navara_feature_component::{
    batch::GlobalBatchIds,
    id::FeatureId,
    model::{ModelBin, ModelGeometry},
    render::RenderableFeature,
};
use navara_frame::{FrameManager, FramePlugin};
use navara_layer::{Cesium3dTilesLayer, DeleteCesium3dTilesLayerMarker, LayerId, LayerStore};
use navara_memory::{MemoryLedger, MemoryPlugin, ReservedCost, SsePressure, TileCost};
use navara_source::{Source, SourceStore, Tiles3dSource};
use navara_tile_component::{TerrainExaggeration, TerrainTileQuadtree};
use navara_window::Window;
use serde_json::{Value, json};

use super::expectation::{
    Failure, INITIAL_SPOT, Outside, Target, WINDOW_HEIGHT, camera_at, in_view,
};
use super::known_bugs::{KnownBug, KnownBugs};
use super::scene::{GLB_BYTES, Scene, Spec, TILESET, Volume, tileset};
use crate::{
    Cesium3dTileContent, Cesium3dTileContentLayerId, Cesium3dTilesMetadataDataRequesterMarker,
    Cesium3dTilesNestedMetadataDataRequesterMarker, Cesium3dTilesNestedTreeMap,
    Cesium3dTilesPlugin, Cesium3dTilesRetentionPool, Cesium3dTilesSubtreeDataRequesterMarker,
    Cesium3dTilesTree, ModelContentIndex, RenderedCesium3dTileContent,
};

const SOURCE_ID: &str = "tiles";
/// GPU bytes the mock frontend reports for a rendered model.
const REPORTED_GPU_BYTES: u64 = 8192;
/// A budget that a handful of contents exceeds.
const TIGHT_BUDGET: u64 = 6 * (GLB_BYTES as u64 + REPORTED_GPU_BYTES);
pub(super) const BUDGETS: [Option<u64>; 3] = [None, Some(u64::MAX), Some(TIGHT_BUDGET)];
/// Frames a deleted layer may take to release what it held: the delete runs
/// after the cleanup in the same chain, so the cleanup sees it a frame later.
const DELETE_GRACE_FRAMES: usize = 2;
/// Frames the settle phase keeps the frontend up to date for.
const SETTLE_FRAMES: usize = 40;

/// Lifecycle states a case reached before settling. The exploration fails
/// when no case reaches one, as its invariants would then hold vacuously.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Reach {
    drawn: bool,
    pooled: bool,
    evicted: bool,
    nested_loaded: bool,
    deleted_while_drawn: bool,
    deleted_while_pooled: bool,
    failed_content: bool,
    /// A fetch answered in the frame before the one that drops its
    /// requester, so that the answer lands with the drop.
    answered_as_dropped: bool,
    /// The settled selection was compared on a layer with a failed content.
    compared_with_failure: bool,
    /// The settled selection was compared on a tree with an ADD tile under
    /// a REPLACE one.
    compared_add_under_replace: bool,
    /// A failed selected tile kept tiles drawn under it in a compared
    /// selection.
    compared_kept_under_failed: bool,
    /// A settled selection, compared or masked, had a failed tile that left
    /// the selection and was selected again with tiles to keep.
    settled_kept_on_reselect: bool,
    /// A case's own steps began beside a layer that drew.
    started_beside_drawn_layer: bool,
    /// A model of a layer landed in the frame that ran its delete.
    deleted_as_model_landed: bool,
    /// The view settled over the memory budget.
    settled_over_budget: bool,
    /// The settled selection was compared on box volumes and drew tiles
    /// under the root.
    compared_refined_boxes: bool,
    /// The settled selection was compared on a tree with a tile without
    /// content whose parent drew tiles under it.
    compared_past_empty: bool,
    /// A subtree of implicit tiling below the root one loaded.
    child_subtree_loaded: bool,
    /// The settled selection was compared and drew implicit tiles below
    /// the implicit root.
    compared_implicit: bool,
}

impl Reach {
    pub(super) const NAMES: [&str; 19] = [
        "drawn",
        "pooled",
        "evicted",
        "nested_loaded",
        "deleted_while_drawn",
        "deleted_while_pooled",
        "failed_content",
        "answered_as_dropped",
        "compared_with_failure",
        "compared_add_under_replace",
        "compared_kept_under_failed",
        "settled_kept_on_reselect",
        "started_beside_drawn_layer",
        "deleted_as_model_landed",
        "settled_over_budget",
        "compared_refined_boxes",
        "compared_past_empty",
        "child_subtree_loaded",
        "compared_implicit",
    ];

    /// Adds what settling reached: it runs long enough to evict, answers
    /// fetches and compares the selection.
    pub(super) fn add_settled(&mut self, settled: Reach) {
        let mut flags = self.flags();
        for (flag, reached) in flags.iter_mut().zip(settled.flags()) {
            *flag |= reached;
        }
        *self = Self::from_flags(flags);
    }

    /// The flags in the order of [`Reach::NAMES`].
    pub(super) fn flags(&self) -> [bool; 19] {
        [
            self.drawn,
            self.pooled,
            self.evicted,
            self.nested_loaded,
            self.deleted_while_drawn,
            self.deleted_while_pooled,
            self.failed_content,
            self.answered_as_dropped,
            self.compared_with_failure,
            self.compared_add_under_replace,
            self.compared_kept_under_failed,
            self.settled_kept_on_reselect,
            self.started_beside_drawn_layer,
            self.deleted_as_model_landed,
            self.settled_over_budget,
            self.compared_refined_boxes,
            self.compared_past_empty,
            self.child_subtree_loaded,
            self.compared_implicit,
        ]
    }

    fn from_flags(f: [bool; 19]) -> Self {
        Self {
            drawn: f[0],
            pooled: f[1],
            evicted: f[2],
            nested_loaded: f[3],
            deleted_while_drawn: f[4],
            deleted_while_pooled: f[5],
            failed_content: f[6],
            answered_as_dropped: f[7],
            compared_with_failure: f[8],
            compared_add_under_replace: f[9],
            compared_kept_under_failed: f[10],
            settled_kept_on_reselect: f[11],
            started_beside_drawn_layer: f[12],
            deleted_as_model_landed: f[13],
            settled_over_budget: f[14],
            compared_refined_boxes: f[15],
            compared_past_empty: f[16],
            child_subtree_loaded: f[17],
            compared_implicit: f[18],
        }
    }
}

/// A fetch the mock frontend runs, as its `data_requested` event gave it.
struct Fetch {
    handle: Handle,
    url: String,
}

/// A layer added by the test and, once deleted, the frame of the delete.
struct Layer {
    entity: Entity,
    id: String,
    slot: usize,
    deleted_at: Option<usize>,
    /// Deleted before its tileset.json loaded.
    deleted_before_tree: bool,
    /// A model of it was added in the frame that ran its delete.
    model_landed_on_delete: bool,
    /// Its own tileset.json request failed for good.
    metadata_failed: bool,
}

pub(super) struct Explorer {
    app: App,
    pub(super) spec: Spec,
    camera: Entity,
    frames: usize,
    next_layer: usize,
    slots: [Option<usize>; 2],
    layers: Vec<Layer>,
    /// Fetches the frontend runs: requested and neither aborted (a
    /// `data_requester_removed` event) nor answered, whatever the engine did
    /// to the requester since.
    outstanding: BTreeMap<Entity, Fetch>,
    /// Requests that failed for good since the last
    /// [`Explorer::take_failures`].
    failures: Vec<Failure>,
    /// Fetches answered since the last frame.
    answered: Vec<Entity>,
    /// How many times each layer requested each URL.
    requests: BTreeMap<(Entity, String), usize>,
    /// Memory pressure coarsened the selection or held fetches back in some
    /// frame.
    pressure_seen: bool,
    /// Layers deleted since the last frame.
    deleted_since_frame: Vec<String>,
    /// URLs the mock server answers with an error.
    failing_urls: BTreeSet<String>,
    /// Models announced to the frontend and not removed since.
    shown: BTreeSet<Entity>,
    /// Every nested-tileset and subtree requester seen, with its layer.
    nested_requesters: BTreeMap<Entity, Entity>,
    /// The URL of every subtree requester seen.
    subtree_urls: BTreeMap<Entity, String>,
    /// Active models whose content was not visible after the last frame.
    ghosts: BTreeSet<Entity>,
    /// The retention pool's entries after the last frame.
    pooled: BTreeSet<Entity>,
    /// Pool entries already outside their layer's tree in their first frame
    /// in the pool: the symptom of [`KnownBug::PooledOutsideTree`].
    pooled_outside_tree: BTreeSet<Entity>,
    /// Per live layer id, the selected tiles that failed for good, as the
    /// expectation had them after the last step: a frame inside a step
    /// that fails another one checks against the tiles of the step before.
    selected_failed: BTreeMap<String, Vec<&'static str>>,
    /// The tiles each layer had loaded after some frame.
    ever_loaded: BTreeSet<(Entity, &'static str)>,
    masked: KnownBugs,
    reach: Reach,
}

impl Explorer {
    pub(super) fn new(scene: Scene, budget: usize, masked: KnownBugs) -> Self {
        let mut app = App::new();
        app.add_plugins((
            FramePlugin,
            BufferStorePlugin,
            MemoryPlugin,
            DataRequesterPlugin,
            FeaturePlugin,
            Cesium3dTilesPlugin,
        ));
        app.init_resource::<EventStore>()
            .init_resource::<LayerStore>()
            .init_resource::<TerrainExaggeration>()
            .insert_resource(TerrainTileQuadtree::new_with_linear_qt())
            .insert_resource(Window {
                width: WINDOW_HEIGHT,
                height: WINDOW_HEIGHT,
                pixel_ratio: 1.,
            });
        let mut sources = SourceStore::default();
        sources.add(
            SOURCE_ID.to_string(),
            Source::Tiles3d(Tiles3dSource {
                source_id: SOURCE_ID.to_string(),
                url: tileset(scene).url_of(TILESET),
                crs: None,
                feature_id_labels: None,
            }),
        );
        app.insert_resource(sources);
        let camera = app
            .world_mut()
            .spawn((CameraMarker, camera_at(INITIAL_SPOT)))
            .id();
        let mut explorer = Self {
            app,
            spec: tileset(scene),
            camera,
            frames: 0,
            next_layer: 0,
            slots: [None; 2],
            layers: vec![],
            outstanding: BTreeMap::new(),
            failures: vec![],
            answered: vec![],
            requests: BTreeMap::new(),
            pressure_seen: false,
            deleted_since_frame: vec![],
            failing_urls: BTreeSet::new(),
            shown: BTreeSet::new(),
            nested_requesters: BTreeMap::new(),
            subtree_urls: BTreeMap::new(),
            ghosts: BTreeSet::new(),
            pooled: BTreeSet::new(),
            pooled_outside_tree: BTreeSet::new(),
            selected_failed: BTreeMap::new(),
            ever_loaded: BTreeSet::new(),
            masked,
            reach: Reach::default(),
        };
        explorer.set_budget(budget);
        explorer
    }

    pub(super) fn reach(&self) -> Reach {
        self.reach
    }

    /// The case's own steps begin now.
    pub(super) fn begin_steps(&mut self) {
        let mut drawn = false;
        for layer in self.live_layers() {
            drawn |= !self.drawn(layer.entity).is_empty();
        }
        self.reach.started_beside_drawn_layer = drawn;
    }

    pub(super) fn look(&mut self, spot: usize) {
        let camera = camera_at(spot);
        self.app.world_mut().entity_mut(self.camera).insert(camera);
    }

    pub(super) fn set_budget(&mut self, budget: usize) {
        self.app
            .world_mut()
            .resource_mut::<MemoryLedger>()
            .budget_bytes = BUDGETS[budget];
    }

    pub(super) fn is_slot_taken(&self, slot: usize) -> bool {
        self.slots[slot].is_some()
    }

    fn live_layers(&self) -> impl Iterator<Item = &Layer> {
        self.layers.iter().filter(|l| l.deleted_at.is_none())
    }

    /// Adds a layer on the shared source into `slot` when it is empty.
    pub(super) fn add_layer(&mut self, slot: usize) {
        if self.slots[slot].is_some() {
            return;
        }
        let id = format!("layer{}", self.next_layer);
        self.next_layer += 1;
        let entity = self
            .app
            .world_mut()
            .spawn(Cesium3dTilesLayer {
                layer_id: id.clone(),
                source_id: Some(SOURCE_ID.to_string()),
                appearances: vec![],
                crs: None,
            })
            .id();
        self.slots[slot] = Some(self.layers.len());
        self.layers.push(Layer {
            entity,
            id,
            slot,
            deleted_at: None,
            deleted_before_tree: false,
            model_landed_on_delete: false,
            metadata_failed: false,
        });
    }

    /// `layer.delete()` on the layer of `slot`, if any.
    pub(super) fn delete_layer(&mut self, slot: usize) {
        let Some(i) = self.slots[slot].take() else {
            return;
        };
        let pool = self.app.world().resource::<Cesium3dTilesRetentionPool>();
        for (_, content) in self.tree_contents(self.layers[i].entity) {
            self.reach.deleted_while_drawn |= self.is_active(content);
            self.reach.deleted_while_pooled |= pool.entries.contains_key(&content);
        }
        self.layers[i].deleted_at = Some(self.frames);
        self.layers[i].deleted_before_tree = !self.has_tree(self.layers[i].entity);
        // A model built but not transferred yet lands in the delete frame.
        let pending = self.untransferred_models(&self.layers[i].id);
        self.layers[i].model_landed_on_delete = pending;
        self.reach.deleted_as_model_landed |= pending;
        self.deleted_since_frame.push(self.layers[i].id.clone());
        let id = self.layers[i].id.clone();
        self.app
            .world_mut()
            .spawn(DeleteCesium3dTilesLayerMarker(id));
    }

    /// The fetches the frontend runs with their URL, in a stable order.
    pub(super) fn outstanding(&self) -> Vec<(Entity, String)> {
        let mut fetches = vec![];
        for (e, fetch) in &self.outstanding {
            fetches.push((*e, fetch.url.clone()));
        }
        fetches
    }

    /// The requests that failed for good since the last call, in order.
    pub(super) fn take_failures(&mut self) -> Vec<Failure> {
        std::mem::take(&mut self.failures)
    }

    /// The loaded tiles of every live layer, by layer id.
    pub(super) fn loaded_by_layer(&self) -> Vec<(String, BTreeSet<&'static str>)> {
        let mut loaded = vec![];
        for layer in self.live_layers() {
            loaded.push((layer.id.clone(), self.loaded(layer.entity)));
        }
        loaded
    }

    /// The server fails the content of the tile `name`, or the root
    /// tileset.json for [`TILESET`], for good; its outstanding fetches fail
    /// now.
    pub(super) fn fail(&mut self, name: &str) {
        let url = self.spec.url_of(name);
        self.failing_urls.insert(url.clone());
        for (e, fetch_url) in self.outstanding() {
            if fetch_url == url {
                self.respond(e, &url);
            }
        }
    }

    /// The server answers the fetch `e` of `url`, with an error when the
    /// URL fails. Mirrors `navara_ecs::App::set_buffer_u8` and
    /// `trigger_data_requester_failed`; the requester may be gone or no
    /// longer pending, as long as no abort reached the frontend.
    pub(super) fn respond(&mut self, e: Entity, url: &str) {
        let handle = self.outstanding.remove(&e).unwrap().handle;
        self.answered.push(e);
        if self.failing_urls.contains(url) {
            self.reach.failed_content |= self.spec.tile_at(url).is_some_and(|t| !t.nested);
            self.record_failures(handle, url);
            self.app
                .world_mut()
                .write_message(BufferStoreFailedEvent { id: e, handle });
            return;
        }
        let world = self.app.world_mut();
        let bytes = self.spec.payload(url);
        world.resource_mut::<BufferStore>().set_u8(handle, bytes);
        world.write_message(BufferStoreLoadedEvent {
            id: e,
            ty: BufferType::U8,
            handle,
        });
    }

    /// Records, for each live layer with a request waiting on `handle`, that
    /// its request for the tile of `url` failed, with what it has loaded now,
    /// or, for tileset.json, that it builds no tree.
    fn record_failures(&mut self, handle: Handle, url: &str) {
        let world = self.app.world();
        let mut waiting = BTreeSet::new();
        for entity in world.iter_entities() {
            if let Some(req) = entity.get::<DataRequester>()
                && req.handle == handle
                && req.is_pending()
                && !entity.contains::<Deleted>()
            {
                let owner = entity
                    .get::<Cesium3dTilesMetadataDataRequesterMarker>()
                    .map(|m| m.0)
                    .or(entity.get::<Cesium3dTileContentLayerId>().map(|m| m.0));
                waiting.extend(owner);
            }
        }
        let Some(tile) = self.spec.tile_at(url).map(|s| s.name) else {
            for layer in &mut self.layers {
                layer.metadata_failed |=
                    layer.deleted_at.is_none() && waiting.contains(&layer.entity);
            }
            return;
        };
        let mut failures = vec![];
        for layer in self.live_layers() {
            if waiting.contains(&layer.entity) {
                failures.push(Failure {
                    layer: layer.id.clone(),
                    tile,
                    loaded: self.loaded(layer.entity),
                });
            }
        }
        self.failures.extend(failures);
    }

    /// Takes the selected tiles that failed for good from `outside`, for
    /// the per-frame check that nothing under them is fetched.
    pub(super) fn track_selected_failed(&mut self, outside: &Outside) {
        let mut selected_failed = BTreeMap::new();
        for layer in self.live_layers() {
            let target = outside.settled_target(&layer.id);
            if !target.selected_failed.is_empty() {
                selected_failed.insert(layer.id.clone(), target.selected_failed);
            }
        }
        self.selected_failed = selected_failed;
    }

    /// The models announced to the frontend and not rendered yet.
    pub(super) fn unreported(&self) -> Vec<Entity> {
        let world = self.app.world();
        let mut models = vec![];
        for e in &self.shown {
            if let Some(RenderableFeature::Model { render_info, .. }) =
                world.get::<RenderableFeature>(*e)
                && !render_info.is_rendered
            {
                models.push(*e);
            }
        }
        models
    }

    /// The frontend has drawn `feature`. Mirrors
    /// `navara_ecs::App::mark_model_is_rendered` and
    /// `report_feature_gpu_bytes`.
    pub(super) fn report(&mut self, feature: Entity) {
        let world = self.app.world_mut();
        let mut renderable = world.get_mut::<RenderableFeature>(feature).unwrap();
        let RenderableFeature::Model {
            render_info,
            feature_id,
            ..
        } = renderable.as_mut()
        else {
            unreachable!();
        };
        render_info.is_rendered = true;
        let model_geometry = *feature_id;
        world.entity_mut(feature).insert(Rendered);
        let content = world
            .resource::<ModelContentIndex>()
            .content_by_model
            .get(&model_geometry)
            .copied();
        if let Some(content) = content {
            let cpu = world.get::<TileCost>(content).map_or(0, |c| c.cpu);
            world.entity_mut(content).insert(TileCost {
                cpu,
                gpu_est: REPORTED_GPU_BYTES,
            });
        }
    }

    /// Runs `frames` frames in which the server answers every fetch and the
    /// frontend renders every model as soon as they are asked for.
    pub(super) fn keep_up(&mut self, frames: usize) -> Result<(), String> {
        for _ in 0..frames {
            self.frame()?;
            for (e, url) in self.outstanding() {
                self.respond(e, &url);
            }
            for feature in self.unreported() {
                self.report(feature);
            }
        }
        Ok(())
    }

    /// Frames pass with nothing else happening, long enough for retained
    /// tiles to become evictable.
    pub(super) fn idle(&mut self) -> Result<(), String> {
        for _ in 0..navara_memory::MIN_RETAIN_FRAMES {
            self.frame()?;
        }
        Ok(())
    }

    /// Runs one frame, lets the frontend read the events it emitted, and
    /// checks the per-frame invariants.
    pub(super) fn frame(&mut self) -> Result<(), String> {
        self.app.update();
        self.frames += 1;
        let pressure = self.app.world().resource::<SsePressure>();
        self.pressure_seen |= pressure.multiplier != 1. || pressure.load_gate_closed;
        for e in std::mem::take(&mut self.answered) {
            let world = self.app.world();
            self.reach.answered_as_dropped |=
                world.get_entity(e).is_err() || world.get::<Deleted>(e).is_some();
        }
        let world = self.app.world_mut();
        let mut events = world.resource_mut::<EventStore>();
        let requested = std::mem::take(&mut events.data_requested);
        let aborted = std::mem::take(&mut events.data_requester_removed);
        let added = std::mem::take(&mut events.renderable_feature_added);
        let removed = std::mem::take(&mut events.renderable_feature_removed);
        events.clear();
        let mut fetched = vec![];
        for e in requested {
            // The event conversion skips an entity without a requester.
            let Some(req) = world.get::<DataRequester>(e) else {
                continue;
            };
            let fetch = Fetch {
                handle: req.handle,
                url: req.url.clone(),
            };
            let owner = world
                .get::<Cesium3dTilesMetadataDataRequesterMarker>(e)
                .map(|m| m.0)
                .or(world.get::<Cesium3dTileContentLayerId>(e).map(|m| m.0));
            if let Some(owner) = owner {
                *self.requests.entry((owner, fetch.url.clone())).or_default() += 1;
                fetched.push((owner, fetch.url.clone()));
            }
            self.outstanding.insert(e, fetch);
            if world
                .get::<Cesium3dTilesNestedMetadataDataRequesterMarker>(e)
                .is_some()
                || world
                    .get::<Cesium3dTilesSubtreeDataRequesterMarker>(e)
                    .is_some()
            {
                if world
                    .get::<Cesium3dTilesSubtreeDataRequesterMarker>(e)
                    .is_some()
                {
                    self.subtree_urls
                        .insert(e, self.outstanding[&e].url.clone());
                }
                let layer = world
                    .get::<Cesium3dTilesMetadataDataRequesterMarker>(e)
                    .unwrap()
                    .0;
                self.nested_requesters.insert(e, layer);
            }
        }
        for e in aborted {
            self.outstanding.remove(&e);
        }
        // A model built in the delete frame lands in it too.
        for id in std::mem::take(&mut self.deleted_since_frame) {
            if self.untransferred_models(&id) {
                self.reach.deleted_as_model_landed = true;
                for layer in &mut self.layers {
                    layer.model_landed_on_delete |= layer.id == id;
                }
            }
        }
        self.shown.extend(added);
        for e in removed {
            self.shown.remove(&e);
        }
        self.record_reach();
        self.check_nothing_fetched_under_failed(&fetched)?;
        self.check_deleted_layers_release(DELETE_GRACE_FRAMES)?;
        self.check_ledger_totals()?;
        self.check_contents_linked()?;
        self.check_no_ghost()
    }

    /// Whether a model of the layer `id` is built but not yet transferred to
    /// the renderer (`transfer_mesh` gives it a renderable).
    fn untransferred_models(&self, id: &str) -> bool {
        let mut pending = false;
        for e in self.app.world().iter_entities() {
            pending |= e.contains::<ModelGeometry>()
                && e.get::<LayerId>().is_some_and(|l| l.0 == id)
                && e.get::<FeatureId>().is_none_or(|f| f.0.is_none())
                && !e.contains::<Deleted>();
        }
        pending
    }

    fn record_reach(&mut self) {
        let world = self.app.world();
        self.reach.pooled |= !world
            .resource::<Cesium3dTilesRetentionPool>()
            .entries
            .is_empty();
        self.reach.evicted |= world.resource::<MemoryLedger>().evicted_count > 0;
        let nested_map = world.resource::<Cesium3dTilesNestedTreeMap>();
        for requester in self.nested_requesters.keys() {
            self.reach.nested_loaded |= nested_map.contains(requester);
        }
        for (requester, fetch) in &self.subtree_urls {
            self.reach.child_subtree_loaded |=
                !fetch.ends_with("/0.0.0.subtree") && nested_map.subtree(requester).is_some();
        }
        let mut drawn = false;
        let mut loaded = vec![];
        for layer in self.live_layers() {
            for (_, content) in self.tree_contents(layer.entity) {
                drawn |= self.is_active(content);
            }
            for name in self.loaded(layer.entity) {
                loaded.push((layer.entity, name));
            }
        }
        self.reach.drawn |= drawn;
        self.ever_loaded.extend(loaded);
    }

    /// The content entity of every tile of `layer`'s tree, by tile name.
    fn tree_contents(&self, layer: Entity) -> Vec<(&'static str, Entity)> {
        fn walk(spec: &Spec, tile: &Cesium3dTileContent, out: &mut Vec<(&'static str, Entity)>) {
            for slot in &tile.contents {
                if let (Some(e), Some(found)) =
                    (slot.rendered_tile_id, spec.tile_of_content(&slot.uri))
                {
                    out.push((found.name, e));
                }
            }
            for child in tile.children.iter().flatten() {
                walk(spec, child, out);
            }
        }
        let mut out = vec![];
        for entity in self.app.world().iter_entities() {
            if let Some(tree) = entity.get::<Cesium3dTilesTree>()
                && tree.layer_id == layer
            {
                walk(&self.spec, &tree.root, &mut out);
            }
        }
        out
    }

    fn has_tree(&self, layer: Entity) -> bool {
        let mut has_tree = false;
        for entity in self.app.world().iter_entities() {
            has_tree |= entity
                .get::<Cesium3dTilesTree>()
                .is_some_and(|t| t.layer_id == layer);
        }
        has_tree
    }

    /// What a reader observes, for the exploration trace: per slot the last
    /// layer added to it, the deleted layers that still hold anything, the
    /// outstanding fetches, the pooled contents and the memory budget.
    pub(super) fn snapshot(&self) -> Value {
        let world = self.app.world();
        let pool = world.resource::<Cesium3dTilesRetentionPool>();
        let none = BTreeSet::new();
        let mut slots = vec![];
        for slot in 0..self.slots.len() {
            let Some(layer) = self.layers.iter().rev().find(|l| l.slot == slot) else {
                slots.push(json!({ "layer": "none" }));
                continue;
            };
            if let Some(at) = layer.deleted_at {
                slots.push(json!({
                    "layer": "deleted",
                    "holds": self.held_by_deleted(layer, &none).is_some(),
                    "cleanup_ran": self.frames >= at + DELETE_GRACE_FRAMES,
                }));
                continue;
            }
            let (mut drawn, mut pooled) = (0, 0);
            for (_, content) in self.tree_contents(layer.entity) {
                drawn += usize::from(self.is_active(content));
                pooled += usize::from(pool.entries.contains_key(&content));
            }
            slots.push(json!({
                "layer": "live",
                "tree": self.has_tree(layer.entity),
                "drawn": drawn,
                "pooled": pooled,
            }));
        }
        let mut deleted_holding = 0;
        for layer in &self.layers {
            deleted_holding += usize::from(
                layer.deleted_at.is_some() && self.held_by_deleted(layer, &none).is_some(),
            );
        }
        let budget = match world.resource::<MemoryLedger>().budget_bytes {
            None => "none",
            Some(u64::MAX) => "unlimited",
            Some(_) => "tight",
        };
        json!({
            "slots": slots,
            "deleted_holding": deleted_holding,
            "fetches": self.outstanding().len(),
            "pooled": pool.entries.len(),
            "budget": budget,
        })
    }

    fn is_active(&self, content: Entity) -> bool {
        let world = self.app.world();
        world
            .get::<RenderedCesium3dTileContent>(content)
            .and_then(|t| t.feature_id)
            .and_then(|geometry| world.get::<FeatureId>(geometry)?.0)
            .filter(|renderable| world.get::<Deleted>(*renderable).is_none())
            .and_then(|renderable| world.get::<RenderableFeature>(renderable))
            .is_some_and(|f| matches!(f, RenderableFeature::Model { active: true, .. }))
    }

    /// What deleted layers keep because of masked bugs: the root metadata
    /// fetch of a layer deleted before its tileset.json loaded, and every
    /// pooled content with its model and fetch.
    fn known_leaks(&self) -> BTreeSet<Entity> {
        let mut leaks = BTreeSet::new();
        let masks_fetch = self.masked.masks(KnownBug::MetadataFetchLeak);
        let masks_pool = self.masked.masks(KnownBug::PoolOnDelete);
        if !masks_fetch && !masks_pool {
            return leaks;
        }
        let world = self.app.world();
        let pool = world.resource::<Cesium3dTilesRetentionPool>();
        let (mut deleted, mut deleted_before_tree) = (BTreeSet::new(), BTreeSet::new());
        for layer in &self.layers {
            if layer.deleted_at.is_some() {
                deleted.insert(layer.entity);
                if layer.deleted_before_tree {
                    deleted_before_tree.insert(layer.entity);
                }
            }
        }
        for e in world.iter_entities() {
            if masks_fetch
                && let Some(m) = e.get::<Cesium3dTilesMetadataDataRequesterMarker>()
                && !e.contains::<Cesium3dTilesNestedMetadataDataRequesterMarker>()
                && deleted_before_tree.contains(&m.0)
            {
                leaks.insert(e.id());
            }
            if masks_pool
                && let Some(t) = e.get::<RenderedCesium3dTileContent>()
                && deleted.contains(&t.layer_id)
                && pool.entries.contains_key(&e.id())
            {
                leaks.insert(e.id());
                leaks.insert(t.data_requester_id);
                if let Some(geometry) = t.feature_id {
                    leaks.insert(geometry);
                    if let Some(renderable) = world.get::<FeatureId>(geometry).and_then(|f| f.0) {
                        leaks.insert(renderable);
                    }
                }
            }
        }
        leaks
    }

    /// A deleted layer holds no tile, model, fetch, pool entry, nested
    /// tileset or layer store entry once its cleanup ran.
    fn check_deleted_layers_release(&self, grace: usize) -> Result<(), String> {
        let world = self.app.world();
        let nested_map = world.resource::<Cesium3dTilesNestedTreeMap>();
        let leaks = self.known_leaks();
        for layer in &self.layers {
            let Some(at) = layer.deleted_at else {
                continue;
            };
            if self.frames < at + grace {
                continue;
            }
            let name = &layer.id;
            if let Some(held) = self.held_by_deleted(layer, &leaks) {
                return Err(format!(
                    "held after delete: deleted {name} still holds {held}"
                ));
            }
            for (requester, owner) in &self.nested_requesters {
                if *owner == layer.entity
                    && (nested_map.contains(requester) || nested_map.subtree(requester).is_some())
                {
                    return Err(format!(
                        "held after delete: deleted {name} still holds the nested \
                         tileset or subtree of {requester:?}"
                    ));
                }
            }
            if let Some(features) = world.resource::<LayerStore>().get(name) {
                // A re-added entry that lists only gone or leaked models.
                let mut stale = true;
                for e in features {
                    stale &= world.get_entity(*e).is_err()
                        || world.get::<Deleted>(*e).is_some()
                        || leaks.contains(e);
                }
                if !(self.masked.masks(KnownBug::LayerStoreReAdd)
                    && layer.model_landed_on_delete
                    && stale)
                {
                    return Err(format!(
                        "held after delete: the layer store still lists deleted {name}"
                    ));
                }
            }
        }
        Ok(())
    }

    /// The first content, model or fetch `layer` still holds, contents
    /// first since a held content also holds its model and fetch.
    fn held_by_deleted(&self, layer: &Layer, leaks: &BTreeSet<Entity>) -> Option<String> {
        let world = self.app.world();
        let pool = world.resource::<Cesium3dTilesRetentionPool>();
        let (mut model, mut fetch) = (None, None);
        for e in world.iter_entities() {
            if leaks.contains(&e.id()) {
                continue;
            }
            if let Some(t) = e.get::<RenderedCesium3dTileContent>()
                && t.layer_id == layer.entity
            {
                let pooled = if pool.entries.contains_key(&e.id()) {
                    " (in the retention pool)"
                } else {
                    ""
                };
                return Some(format!("the content {:?}{pooled}", e.id()));
            }
            if e.get::<Deleted>().is_some() {
                continue;
            }
            if model.is_none()
                && e.get::<LayerId>().is_some_and(|l| l.0 == layer.id)
                && (e.contains::<RenderableFeature>() || e.contains::<ModelGeometry>())
            {
                model = Some(format!("the model {:?}", e.id()));
            }
            if fetch.is_none()
                && let Some(req) = e.get::<DataRequester>()
            {
                let owner = e
                    .get::<Cesium3dTilesMetadataDataRequesterMarker>()
                    .map(|m| m.0)
                    .or(e.get::<Cesium3dTileContentLayerId>().map(|m| m.0));
                if owner == Some(layer.entity) {
                    fetch = Some(format!("the fetch {:?} of {}", e.id(), req.url));
                }
            }
        }
        model.or(fetch)
    }

    /// Nothing under a selected tile that failed for good is fetched to
    /// stand in for it. `fetched` holds the URLs each layer requested in the
    /// frame.
    fn check_nothing_fetched_under_failed(
        &self,
        fetched: &[(Entity, String)],
    ) -> Result<(), String> {
        let frustum = self.app.world().get::<CameraFrustum>(self.camera).unwrap();
        for (owner, url) in fetched {
            let Some(layer) = self.live_layers().find(|l| l.entity == *owner) else {
                continue;
            };
            let Some(failed) = self.selected_failed.get(&layer.id) else {
                continue;
            };
            // tileset.json is above every tile.
            let Some(tile) = self.spec.tile_at(url) else {
                continue;
            };
            let ancestors = self.spec.ancestors(tile.name).unwrap();
            let refetch = self.masked.masks(KnownBug::RefetchUnderFailed)
                && self.ever_loaded.contains(&(layer.entity, tile.name));
            if let Some(i) = ancestors.iter().position(|a| failed.contains(&a.name))
                && !refetch
                && !(self.masked.masks(KnownBug::PreloadUnderFailed)
                    && (!in_view(frustum, if i == 0 { tile } else { ancestors[i - 1] })
                        || (tile.nested && self.failing_urls.contains(url))))
            {
                let a = ancestors[i];
                return Err(format!(
                    "fetched under a failed tile: {} fetched {url} under the selected {}, \
                     which failed for good",
                    layer.id, a.name
                ));
            }
        }
        Ok(())
    }

    /// The ledger's incremental totals equal the sum of the live entries.
    fn check_ledger_totals(&mut self) -> Result<(), String> {
        let world = self.app.world_mut();
        let mut gpu = 0;
        for cost in world.query::<&TileCost>().iter(world) {
            gpu += cost.gpu_est;
        }
        let mut reserved = 0;
        for cost in world.query::<&ReservedCost>().iter(world) {
            reserved += cost.bytes();
        }
        let ledger = world.resource::<MemoryLedger>();
        if ledger.gpu_bytes_est != gpu || ledger.reserved_bytes != reserved {
            return Err(format!(
                "ledger off the costs: the ledger counts {} gpu / {} reserved bytes, the \
                 entities {gpu} / {reserved}",
                ledger.gpu_bytes_est, ledger.reserved_bytes
            ));
        }
        Ok(())
    }

    /// Every content of a live layer hangs off its own layer's trees exactly
    /// once, and every pool entry is a content, hidden and untouched, that
    /// stays there.
    fn check_contents_linked(&mut self) -> Result<(), String> {
        let world = self.app.world();
        let mut linked = BTreeMap::new();
        let mut live = BTreeSet::new();
        for layer in self.live_layers() {
            live.insert(layer.entity);
            for (name, e) in self.tree_contents(layer.entity) {
                if let Some((_, other)) = linked.insert(e, (layer.entity, name)) {
                    return Err(format!(
                        "content not linked once: {e:?} is linked from both {other} and {name}"
                    ));
                }
            }
        }
        let in_own_tree = |e: &Entity, t: &RenderedCesium3dTileContent| {
            linked.get(e).is_some_and(|(layer, _)| *layer == t.layer_id)
        };
        let pool = world.resource::<Cesium3dTilesRetentionPool>();
        let mut pooled = BTreeSet::new();
        let mut pooled_outside_tree = BTreeSet::new();
        for e in pool.entries.keys() {
            pooled.insert(*e);
            let Some(t) = world.get::<RenderedCesium3dTileContent>(*e) else {
                return Err(format!(
                    "content not linked once: the pool holds the despawned {e:?}"
                ));
            };
            if t.is_visible || t.touched {
                return Err(format!(
                    "content not linked once: the pool holds the visible or touched {e:?}"
                ));
            }
            if !live.contains(&t.layer_id) || in_own_tree(e, t) {
                continue;
            }
            if self.masked.masks(KnownBug::PooledOutsideTree)
                && (!self.pooled.contains(e) || self.pooled_outside_tree.contains(e))
            {
                pooled_outside_tree.insert(*e);
                continue;
            }
            return Err(format!(
                "pooled content not revivable: the pool holds {e:?}, which is in no tree of its layer"
            ));
        }
        for e in world.iter_entities() {
            if let Some(t) = e.get::<RenderedCesium3dTileContent>()
                && live.contains(&t.layer_id)
                && !in_own_tree(&e.id(), t)
                && !pool.entries.contains_key(&e.id())
            {
                return Err(format!(
                    "content not linked once: the content {:?} is in no tree of its layer",
                    e.id()
                ));
            }
        }
        self.pooled = pooled;
        self.pooled_outside_tree.extend(pooled_outside_tree);
        Ok(())
    }

    /// An active model belongs to a visible content; the cleanup syncs a
    /// model spawned for an already hidden content one frame later.
    fn check_no_ghost(&mut self) -> Result<(), String> {
        let world = self.app.world_mut();
        let mut active = vec![];
        let mut query = world.query_filtered::<(Entity, &RenderableFeature), Without<Deleted>>();
        for (e, feature) in query.iter(world) {
            if let RenderableFeature::Model {
                active: true,
                feature_id,
                ..
            } = feature
            {
                active.push((e, *feature_id));
            }
        }
        let world = self.app.world();
        let index = world.resource::<ModelContentIndex>();
        let mut ghosts = BTreeSet::new();
        for (e, geometry) in active {
            let visible = index
                .content_by_model
                .get(&geometry)
                .and_then(|c| world.get::<RenderedCesium3dTileContent>(*c))
                .is_some_and(|t| t.is_visible);
            if !visible {
                ghosts.insert(e);
            }
        }
        let previous = std::mem::replace(&mut self.ghosts, ghosts);
        if let Some(e) = previous.intersection(&self.ghosts).next() {
            return Err(format!(
                "model left active over hidden content: the model {e:?} stays active over a hidden content"
            ));
        }
        Ok(())
    }

    /// The tiles of `layer` whose content is loaded: drawn, hidden or
    /// pooled, so with its model reported rendered.
    fn loaded(&self, layer: Entity) -> BTreeSet<&'static str> {
        let world = self.app.world();
        let mut loaded = BTreeSet::new();
        for (name, e) in self.tree_contents(layer) {
            let rendered = world
                .get::<RenderedCesium3dTileContent>(e)
                .and_then(|t| t.feature_id)
                .and_then(|geometry| world.get::<FeatureId>(geometry)?.0)
                .filter(|renderable| world.get::<Deleted>(*renderable).is_none())
                .and_then(|renderable| world.get::<RenderableFeature>(renderable))
                .is_some_and(|f| {
                    matches!(f, RenderableFeature::Model { render_info, .. } if render_info.is_rendered)
                });
            if rendered {
                loaded.insert(name);
            }
        }
        loaded
    }

    /// The tiles of `layer` drawn in view.
    fn drawn(&self, layer: Entity) -> BTreeSet<&'static str> {
        let frustum = self.app.world().get::<CameraFrustum>(self.camera).unwrap();
        let mut drawn = BTreeSet::new();
        for (name, e) in self.tree_contents(layer) {
            if self.is_active(e) && in_view(frustum, self.spec.find(name).unwrap()) {
                drawn.insert(name);
            }
        }
        drawn
    }

    /// Keeps the frontend up to date until nothing changes, then checks the
    /// settled state against the selection `outside` computes, once it has
    /// the failures settling delivered.
    pub(super) fn settle_and_check(&mut self, outside: &mut Outside) -> Result<(), String> {
        self.keep_up(SETTLE_FRAMES)?;
        self.frame()?;
        for failure in self.take_failures() {
            outside.fail(failure);
        }
        self.check_nothing_fetched()?;
        self.check_deleted_layers_release(0)?;
        self.check_buffers_referenced()?;
        self.check_within_budget()?;
        let pressure = self.app.world().resource::<SsePressure>();
        if pressure.multiplier != 1. || pressure.load_gate_closed {
            // Memory pressure coarsens the selection and holds fetches back:
            // only the resource invariants apply.
            return Ok(());
        }
        let mut compared = Reach::default();
        for layer in self.live_layers() {
            let target = outside.settled_target(&layer.id);
            if self.pressure_seen && !target.selected_failed.is_empty() {
                // Which tiles were selected, and so drawn, when a selected
                // tile failed depends on the pressure then.
                continue;
            }
            compared.settled_kept_on_reselect |= !target.kept_on_reselect.is_empty();
            let failed = outside.failed(&layer.id);
            if self.check_layer_settled(layer, &target, failed)? {
                compared.compared_with_failure |= failed.is_some_and(|f| !f.is_empty());
                compared.compared_add_under_replace |= self.spec.children.iter().any(|c| c.add);
                compared.compared_kept_under_failed |=
                    target.kept.iter().any(|k| target.tiles.contains(k));
                compared.compared_refined_boxes |= self.spec.volume == Volume::Box
                    && target.tiles.iter().any(|t| *t != self.spec.name);
                compared.compared_implicit |= target.tiles.iter().any(|t| {
                    self.spec
                        .find(t)
                        .and_then(|spec| spec.implicit)
                        .is_some_and(|at| at.level > 0)
                });
                compared.compared_past_empty |= self.spec.empty_tile().is_some_and(|empty| {
                    let parent = self
                        .spec
                        .ancestors(empty.name)
                        .unwrap()
                        .first()
                        .map(|p| p.name);
                    target.tiles.iter().any(|t| {
                        let ancestors = self.spec.ancestors(t).unwrap();
                        parent.is_none_or(|p| ancestors.iter().any(|a| a.name == p))
                    })
                });
            }
        }
        self.reach.add_settled(compared);
        Ok(())
    }

    /// Whether the fetch `e` of `url` refetches a culled ADD child under a
    /// REPLACE tile for the same layer ([`KnownBug::AddChildRefetch`],
    /// masked).
    fn is_culled_add_child_refetch(&self, e: Entity, url: &str) -> bool {
        let world = self.app.world();
        let Some(owner) = world.get::<Cesium3dTileContentLayerId>(e).map(|m| m.0) else {
            return false;
        };
        self.is_culled_add_child_refetched(owner, url)
    }

    /// Whether `layer` requested `url`, the content of a culled ADD child
    /// under a REPLACE tile, more than once ([`KnownBug::AddChildRefetch`],
    /// masked).
    fn is_culled_add_child_refetched(&self, layer: Entity, url: &str) -> bool {
        let frustum = self.app.world().get::<CameraFrustum>(self.camera).unwrap();
        let Some(child) = self.spec.tile_at(url).filter(|t| !t.nested) else {
            return false;
        };
        let under_replace = self
            .spec
            .ancestors(child.name)
            .unwrap()
            .first()
            .is_some_and(|p| !p.add);
        self.masked.masks(KnownBug::AddChildRefetch)
            && child.add
            && under_replace
            && !in_view(frustum, child)
            && self
                .requests
                .get(&(layer, url.to_string()))
                .is_some_and(|n| *n > 1)
    }

    /// A settled view fetches nothing, but the refetched ADD child of the
    /// masked bug.
    fn check_nothing_fetched(&self) -> Result<(), String> {
        let mut still = vec![];
        for (e, url) in self.outstanding() {
            if !self.is_culled_add_child_refetch(e, &url) {
                still.push((e, url));
            }
        }
        if !still.is_empty() {
            return Err(format!("not idle once settled: still fetching {still:?}"));
        }
        Ok(())
    }

    /// Checks the settled drawn tiles of `layer` against `target`; returns
    /// whether they were compared, i.e. not a known bug's symptom.
    fn check_layer_settled(
        &self,
        layer: &Layer,
        target: &Target,
        failed: Option<&BTreeSet<&'static str>>,
    ) -> Result<bool, String> {
        if !self.check_tree_built(layer)? {
            return Ok(false);
        }
        let drawn = self.drawn(layer.entity);
        if self.is_known_selection_bug(layer.entity, &drawn, target, failed) {
            return Ok(false);
        }
        for name in &drawn {
            for ancestor in self.spec.ancestors(name).unwrap() {
                if !ancestor.add && drawn.contains(ancestor.name) {
                    return Err(format!(
                        "drawn twice once settled: {}: {name} is drawn under the drawn {}; \
                         drawn: {drawn:?}",
                        layer.id, ancestor.name
                    ));
                }
            }
        }
        if drawn != target.tiles {
            return Err(format!(
                "settled off the selection: {} settled on {drawn:?}, but the selection is \
                 {:?}",
                layer.id, target.tiles
            ));
        }
        Ok(true)
    }

    /// Whether `layer` built its tree; only its own tileset.json request
    /// failing leaves it without one.
    fn check_tree_built(&self, layer: &Layer) -> Result<bool, String> {
        if self.has_tree(layer.entity) {
            return Ok(true);
        }
        if layer.metadata_failed {
            return Ok(false);
        }
        Err(format!(
            "settled off the selection: {} never built its tree",
            layer.id
        ))
    }

    /// Whether `drawn` differs from `target` exactly as masked known bugs
    /// make it: each extra tile is a REPLACE tile kept drawn over its
    /// children because one of them failed
    /// ([`KnownBug::FailedChildParent`]) or is a refetched ADD tile out of
    /// view ([`KnownBug::AddChildRefetch`]); each missing one is a
    /// kept tile with a failed sibling
    /// ([`KnownBug::KeptBesideFailedDropped`]), kept by the root of a
    /// tileset or a nested one ([`KnownBug::KeptUnderFailedRootDropped`]),
    /// kept by a failed tile selected again
    /// ([`KnownBug::KeptNotRedrawnOnReselect`]), or under such an extra
    /// REPLACE tile drawn over a failed child.
    fn is_known_selection_bug(
        &self,
        layer: Entity,
        drawn: &BTreeSet<&'static str>,
        target: &Target,
        failed: Option<&BTreeSet<&'static str>>,
    ) -> bool {
        if *drawn == target.tiles {
            return false;
        }
        // A nested tileset's tile passes through to its root.
        let failed_child = |spec: &Spec| {
            let has_failed = |s: &Spec| failed.is_some_and(|f| f.contains(s.name));
            spec.children
                .iter()
                .any(|c| has_failed(c) || (c.nested && has_failed(&c.children[0])))
        };
        let refetched_add_child = |spec: &Spec| {
            spec.children
                .iter()
                .any(|c| self.is_culled_add_child_refetched(layer, &self.spec.url_of(c.name)))
        };
        let kept_by_root = |name: &str| {
            let ancestors = self.spec.ancestors(name).unwrap();
            ancestors.iter().enumerate().any(|(i, a)| {
                target.selected_failed.contains(&a.name)
                    && ancestors.get(i + 1).is_none_or(|parent| parent.nested)
            })
        };
        // REPLACE tiles drawn over a failed child.
        let mut over_failed = BTreeSet::new();
        for name in drawn.difference(&target.tiles) {
            let spec = self.spec.find(name).unwrap();
            if !spec.add && self.masked.masks(KnownBug::FailedChildParent) && failed_child(spec) {
                over_failed.insert(*name);
                continue;
            }
            if spec.add || !refetched_add_child(spec) {
                return false;
            }
        }
        for name in target.tiles.difference(drawn) {
            let ancestors = self.spec.ancestors(name).unwrap();
            let beside_failed = self.masked.masks(KnownBug::KeptBesideFailedDropped)
                && ancestors.first().is_some_and(|p| failed_child(p));
            let root =
                self.masked.masks(KnownBug::KeptUnderFailedRootDropped) && kept_by_root(name);
            let reselected = self.masked.masks(KnownBug::KeptNotRedrawnOnReselect)
                && target.kept_on_reselect.contains(name);
            // The parent drawn over a failed child stands in for its area.
            let covered = ancestors.iter().any(|a| over_failed.contains(a.name));
            if !(target.kept.contains(name) && (beside_failed || root || reselected || covered)) {
                return false;
            }
        }
        true
    }

    /// Once settled over the memory budget, nothing in the retention pool may
    /// be evicted any more.
    fn check_within_budget(&mut self) -> Result<(), String> {
        let world = self.app.world();
        let ledger = world.resource::<MemoryLedger>();
        let usage = ledger.usage(world.resource::<BufferStore>().total_bytes() as u64)
            + ledger.pending_evicted_gpu_bytes;
        if !ledger.over_budget(usage) {
            return Ok(());
        }
        self.reach.settled_over_budget = true;
        let frame = world.resource::<FrameManager>().rendered_frame();
        let mut evictable = 0;
        for entry in world
            .resource::<Cesium3dTilesRetentionPool>()
            .entries
            .values()
        {
            evictable += usize::from(navara_memory::eviction::is_evictable(
                entry.retained_at,
                frame,
            ));
        }
        if evictable > 0 {
            return Err(format!(
                "evictable tiles kept over the budget: usage {usage} is over the budget with \
                 {evictable} evictable pooled contents"
            ));
        }
        Ok(())
    }

    /// Once settled, every buffer belongs to a live fetch or model, and with
    /// no layer left nothing is held.
    fn check_buffers_referenced(&mut self) -> Result<(), String> {
        let leaks = self.known_leaks();
        let no_layer_left = self.layers.iter().all(|l| l.deleted_at.is_some());
        let world = self.app.world_mut();
        let mut referenced: BTreeSet<Handle> = BTreeSet::new();
        let mut leaked: BTreeSet<Handle> = BTreeSet::new();
        let (mut contents, mut requesters, mut features) = (0, 0, 0);
        for e in world.iter_entities() {
            let is_leak = leaks.contains(&e.id());
            if let Some(r) = e.get::<DataRequester>() {
                referenced.insert(r.handle);
                if is_leak {
                    leaked.insert(r.handle);
                } else {
                    requesters += 1;
                }
            }
            if let Some(b) = e.get::<ModelBin>() {
                referenced.insert(b.handle);
                if is_leak {
                    leaked.insert(b.handle);
                }
            }
            if let Some(b) = e.get::<GlobalBatchIds>() {
                referenced.insert(b.handle);
            }
            if !is_leak {
                contents += usize::from(e.contains::<RenderedCesium3dTileContent>());
                features += usize::from(e.contains::<RenderableFeature>());
            }
        }
        let buf = world.resource::<BufferStore>();
        let mut held = 0;
        let mut held_by_leaks = 0;
        for handle in &referenced {
            if buf.get(handle).is_some() {
                held += 1;
                held_by_leaks += usize::from(leaked.contains(handle));
            }
        }
        if buf.len() != held {
            return Err(format!(
                "held after delete: the buffer store holds {} buffers, {held} of them \
                 referenced",
                buf.len()
            ));
        }
        let buffers = buf.len() - held_by_leaks;
        if no_layer_left && buffers + contents + requesters + features > 0 {
            return Err(format!(
                "held after delete: no layer is left, but {buffers} buffers, \
                 {contents} contents, {requesters} fetches and {features} models are"
            ));
        }
        Ok(())
    }
}

impl Explorer {
    /// [`Explorer::keep_up`], but the server never answers the fetches whose
    /// URL contains one of `held`.
    pub(super) fn keep_up_holding(&mut self, frames: usize, held: &[&str]) -> Result<(), String> {
        for _ in 0..frames {
            self.frame()?;
            for (e, url) in self.outstanding() {
                if !held.iter().any(|h| url.contains(h)) {
                    self.respond(e, &url);
                }
            }
            for feature in self.unreported() {
                self.report(feature);
            }
        }
        Ok(())
    }

    /// Puts the camera at `position` looking at `target`, with `up` and a
    /// vertical field of view of `fov_deg`.
    pub(super) fn look_from(
        &mut self,
        position: navara_math::Vec3,
        target: navara_math::Vec3,
        up: navara_math::Vec3,
        fov_deg: f64,
    ) {
        let transform = navara_math::Transform::from_translation(position).looking_at(target, up);
        let frustum = CameraFrustum::new(&transform, 1., 1e9, fov_deg.to_radians(), 1.);
        self.app
            .world_mut()
            .entity_mut(self.camera)
            .insert((transform, frustum));
    }

    /// The tiles the layer in `slot` draws now.
    pub(super) fn drawn_by_slot(&self, slot: usize) -> BTreeSet<&'static str> {
        self.drawn(self.layers[self.slots[slot].unwrap()].entity)
    }
}

/// The tiles a layer draws at `spot` once every fetch is answered.
pub(super) fn drawn_at(scene: Scene, spot: usize) -> BTreeSet<&'static str> {
    let mut explorer = Explorer::new(scene, 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.look(spot);
    explorer.keep_up(20).unwrap();
    explorer.drawn(explorer.layers[explorer.slots[0].unwrap()].entity)
}

/// The first layer's tileset.json fails; the second layer's request is
/// answered after that, and its tree is not built yet: only the first
/// layer may settle without a tree.
#[test]
fn it_should_skip_only_the_layer_whose_own_tileset_json_failed() {
    let mut explorer = Explorer::new(Scene::spheres(false), 0, KnownBugs::NONE);
    explorer.add_layer(0);
    explorer.frame().unwrap();
    explorer.fail(TILESET);
    explorer.frame().unwrap();
    explorer.add_layer(1);
    explorer.frame().unwrap();
    explorer.failing_urls.clear();
    for (e, url) in explorer.outstanding() {
        explorer.respond(e, &url);
    }
    let failed = &explorer.layers[explorer.slots[0].unwrap()];
    let answered = &explorer.layers[explorer.slots[1].unwrap()];
    assert_eq!(explorer.check_tree_built(failed), Ok(false));
    let e = explorer.check_tree_built(answered).unwrap_err();
    assert!(e.contains("layer1 never built its tree"), "{e}");
}
