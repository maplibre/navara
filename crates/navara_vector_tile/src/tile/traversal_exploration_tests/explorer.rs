//! The app under test with its mocked source and frontend, the invariants
//! checked every pass and once settled, and the states reached.

use std::cell::RefCell;
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};

use bevy_app::{App, PreUpdate, Update};
use bevy_ecs::{prelude::*, system::RunSystemOnce};
use navara_buffer_store::BufferStore;
use navara_camera::CameraFrustum;
use navara_component::Deleted;
use navara_core::{TileXYZ, WGS84_64};
use navara_data_requester::{DataRequester, DataRequesterStatus};
use navara_feature_component::{
    Dormant, DormantAfterCommit,
    batch::{BatchTable, BatchedFeature},
    id::FeatureId,
    render::{PointRenderInformation, RenderableFeature},
};
use navara_fog::{DynamicSseTerm, Fog};
use navara_frame::FrameManager;
use navara_globe::Globe;
use navara_layer::{LayerId, LayerStore};
use navara_math::Transform;
use navara_memory::{
    MIN_RETAIN_FRAMES, MemoryLedger, ReserveEstimates, SsePressure, TileCost,
    eviction::is_evictable, reset_pending_evicted_gpu_bytes, update_sse_pressure,
};
use navara_occluder::ellipsoidal_occluder::EllipsoidalOccluder;
use navara_tile_component::{MinZoomDescentBudget, Tile, VectorTile, VectorTileQuadtree};
use navara_window::Window;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::tile::render::{OwningVectorTile, RenderedTile, VectorTileGpuCost};
use crate::tile::supplement::{TileSupplement, advance_supplements, supplement_source_tiles};
use crate::tile::system::keep_drawn_descendants_tests::{
    Coords, MockSource, Scene, draped, look_with_fov, set_max_sse, setup, traversal_config,
    traverse,
};
use crate::tile::system::{clear_caches, enforce_memory_budget, transfer_mesh, update_tiles};
use crate::tile::traverse::{raise_aabb, vector_tile_height_range};
use crate::{
    AddedSourceLayers, VectorResolveRevision, VectorTileFeatureMarker, VectorTileSourceCache,
    VectorTileSourceResources,
    layer::{resource::LayerResources, tile_cache_manager::TileCacheManager},
    source::TileSource,
};

use super::expectation::{ROOT, Target, all_tiles, ancestors_and_self, children, uppermost_under};
use super::known_bugs::{KnownBug, KnownBugs};

/// What the source and its layers are like, beyond the zoom range.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Variant {
    /// A clamp-to-ground layer: tiles outside the frustum are drawn without
    /// descending, and the globe's max SSE applies.
    pub(super) texturized: bool,
    /// `min_zoom` 2 with a descent budget of [`MIN_ZOOM_BUDGET`] tiles.
    pub(super) min_zoom_budget: bool,
    /// Some tiles parse to no features ([`Variant::is_empty_tile`]).
    pub(super) empty_tiles: bool,
    /// The source has no data for some tiles, and reports it without a
    /// fetch ([`Variant::is_absent_tile`]).
    pub(super) absent_tiles: bool,
    /// A memory budget of [`TIGHT_BUDGET`] tiles, with the real load gate
    /// (nothing is delivered while it is closed) and eviction.
    pub(super) tight_budget: bool,
    /// With `absent_tiles`, the source has data for only one child of each
    /// tile it has no data for ([`Variant::is_absent_tile`]).
    pub(super) lone_children: bool,
}

/// The layer the source starts with.
pub(super) const FIRST_LAYER: &str = "test";

/// Each built tile costs one byte, and so do the features of the layers
/// added to it.
pub(super) const TIGHT_BUDGET: u64 = 16;

pub(super) const MIN_ZOOM: usize = 2;
pub(super) const MIN_ZOOM_BUDGET: usize = 2;

impl Variant {
    pub(super) fn from_bits(bits: u8) -> Self {
        Self {
            texturized: bits & 1 != 0,
            min_zoom_budget: bits & 2 != 0,
            empty_tiles: bits & 4 != 0,
            tight_budget: bits & 8 != 0,
            absent_tiles: bits & 16 != 0,
            lone_children: bits & 32 != 0,
        }
    }

    /// Half the tiles above `max_zoom`, as in an archive missing coarse
    /// levels, and every child of a third of the tiles, as in a sparse one
    /// whose parent is the finest data. The root is among them only with a
    /// `max_zoom` of 3. With `lone_children`, so are the children of those
    /// tiles but the first, as in an archive whose data there lies in one
    /// corner.
    pub(super) fn is_absent_tile(&self, (x, y, z): Coords, max_zoom: usize) -> bool {
        let is_listed = |(x, y, z): Coords| {
            z < max_zoom && (x * 5 + y * 3 + z) % 4 >= 2
                || z > 0 && (x / 2 * 7 + y / 2 * 5 + z) % 3 == 0
                || z == 0 && max_zoom == 3
        };
        self.absent_tiles
            && (is_listed((x, y, z))
                || self.lone_children
                    && z > 0
                    && (x % 2, y % 2) != (0, 0)
                    && is_listed((x / 2, y / 2, z - 1)))
    }

    /// The root among them.
    pub(super) fn is_empty_tile(&self, (x, y, z): Coords) -> bool {
        self.empty_tiles && (x * 7 + y * 3 + z * 2) % 5 == 0
    }
}

/// The states a case reached, so that the invariants over them do not hold
/// vacuously.
#[derive(Clone, Copy, Default)]
pub(super) struct Reach {
    /// A pass ended with tiles drawn.
    pub(super) drawn: bool,
    /// Finer tiles replaced a drawn one.
    pub(super) zoom_in_handover: bool,
    /// A coarser tile replaced drawn ones.
    pub(super) zoom_out_handover: bool,
    /// Drawn tiles stayed while the coarser tile replacing them loads.
    pub(super) zoom_out_hold: bool,
    /// A coarser tile was selected in the pass right after the tiles under
    /// it started being drawn.
    pub(super) zoom_out_after_first_draw: bool,
    /// A tile in view failed for good.
    pub(super) failed_in_view: bool,
    /// The memory budget pooled a tile.
    pub(super) retained: bool,
    /// A tile was evicted from the source.
    pub(super) evicted: bool,
    /// A tile stood in for a selected tile that failed for good.
    pub(super) kept_under_failed: bool,
    /// A hidden or pooled tile in view stood in for a selected tile that
    /// failed for good.
    pub(super) kept_hidden: bool,
    /// A texturized tile outside the frustum was drawn.
    pub(super) drawn_outside_frustum: bool,
    /// A tile with drawn tiles under it left the view and came back while
    /// its own data was not requested, loading, loaded but not built, or
    /// built.
    pub(super) reentered_unloaded: bool,
    pub(super) reentered_loading: bool,
    pub(super) reentered_ready_unbuilt: bool,
    pub(super) reentered_built: bool,
    /// The `min_zoom` descent budget ran out on a tile in view.
    pub(super) budget_spent_in_view: bool,
    /// A tile stayed drawn under a tile in view the `min_zoom` descent
    /// budget left out.
    pub(super) kept_under_budget_culled: bool,
    /// A selected tile parsed to no features.
    pub(super) empty_selected: bool,
    /// Drawn tiles under a selected tile the source has no data for were
    /// hidden, with no ancestor standing in.
    pub(super) absent_hid_drawn: bool,
    /// A tile not meeting the error was drawn as the finest data where the
    /// source has no data for a child of it in view.
    pub(super) stood_in_for_absent: bool,
    /// A tile kept drawn outside the view was evicted.
    pub(super) off_view_evicted: bool,
    /// Settled above the eviction target and within the budget, with the
    /// load gate closed.
    pub(super) settled_gate_closed_in_band: bool,
    /// Settled with a built texturized tile where nothing is drawn, under a
    /// selected tile the source has no data for.
    pub(super) settled_built_under_absent: bool,
    /// A tile stayed drawn under a selected tile that failed for good, under
    /// a tile the source has no data for with no failed tile above it.
    pub(super) kept_under_absent: bool,
    /// Such a tile stopped being drawn while the tile without data stayed
    /// selected.
    pub(super) kept_released_under_absent: bool,
    /// The root was selected, or stood in for selected tiles of a
    /// texturized layer, while loaded but not built, with tiles under it
    /// drawn.
    pub(super) root_held_unbuilt: bool,
    /// The features of an added layer joined a drawn tile.
    pub(super) joined_drawn: bool,
    /// They joined a tile that had parsed to no features.
    pub(super) joined_empty: bool,
    /// A layer was added while a selected tile was still building.
    pub(super) added_while_building: bool,
    /// A tile waited for two supplements at once.
    pub(super) two_supplements: bool,
    /// The data of a supplement failed to load.
    pub(super) supplement_failed: bool,
    /// A layer was deleted while tiles waited for its features.
    pub(super) deleted_while_waiting: bool,
    /// A tile still waiting for features was destroyed.
    pub(super) destroyed_while_waiting: bool,
    /// Passes run, tiles that stopped being drawn, and the most in one pass.
    pub(super) passes: usize,
    pub(super) hidden: usize,
    pub(super) hidden_max: usize,
}

impl Reach {
    pub(super) const NAMES: [&'static str; 33] = [
        "drawn",
        "zoom_in_handover",
        "zoom_out_handover",
        "zoom_out_hold",
        "zoom_out_after_first_draw",
        "failed_in_view",
        "retained",
        "evicted",
        "kept_under_failed",
        "kept_hidden",
        "drawn_outside_frustum",
        "reentered_unloaded",
        "reentered_loading",
        "reentered_ready_unbuilt",
        "reentered_built",
        "budget_spent_in_view",
        "kept_under_budget_culled",
        "empty_selected",
        "absent_hid_drawn",
        "stood_in_for_absent",
        "off_view_evicted",
        "settled_gate_closed_in_band",
        "settled_built_under_absent",
        "kept_under_absent",
        "kept_released_under_absent",
        "root_held_unbuilt",
        "joined_drawn",
        "joined_empty",
        "added_while_building",
        "two_supplements",
        "supplement_failed",
        "deleted_while_waiting",
        "destroyed_while_waiting",
    ];

    pub(super) fn flags(&self) -> [bool; 33] {
        [
            self.drawn,
            self.zoom_in_handover,
            self.zoom_out_handover,
            self.zoom_out_hold,
            self.zoom_out_after_first_draw,
            self.failed_in_view,
            self.retained,
            self.evicted,
            self.kept_under_failed,
            self.kept_hidden,
            self.drawn_outside_frustum,
            self.reentered_unloaded,
            self.reentered_loading,
            self.reentered_ready_unbuilt,
            self.reentered_built,
            self.budget_spent_in_view,
            self.kept_under_budget_culled,
            self.empty_selected,
            self.absent_hid_drawn,
            self.stood_in_for_absent,
            self.off_view_evicted,
            self.settled_gate_closed_in_band,
            self.settled_built_under_absent,
            self.kept_under_absent,
            self.kept_released_under_absent,
            self.root_held_unbuilt,
            self.joined_drawn,
            self.joined_empty,
            self.added_while_building,
            self.two_supplements,
            self.supplement_failed,
            self.deleted_while_waiting,
            self.destroyed_while_waiting,
        ]
    }
}

/// A tile's culling and error for the current camera, computed with the tile
/// geometry the traversal uses.
#[derive(Clone, Copy)]
pub(super) struct Probe {
    pub(super) occluded: bool,
    /// Outside the frustum, with the AABB raised by the feature height.
    pub(super) outside: bool,
    /// Outside the frustum by the test a texturized traversal uses.
    pub(super) outside_texturized: bool,
    pub(super) sse: f64,
}

pub(super) struct Explorer {
    pub(super) app: App,
    pub(super) scene: Scene,
    pub(super) max_sse_choices: Vec<f64>,
    pub(super) masked: KnownBugs,
    pub(super) drawn: BTreeSet<Coords>,
    /// The tiles drawn before the last pass.
    pub(super) previous: BTreeSet<Coords>,
    pub(super) reach: Reach,
    /// [`Self::probe_full`] per tile, for the current camera.
    pub(super) probes: RefCell<FxHashMap<Coords, Probe>>,
    pub(super) variant: Variant,
    /// The camera's longitude in degrees and whether its view is narrow.
    pub(super) camera: (f64, bool),
    /// The index of the max SSE in `max_sse_choices`.
    pub(super) max_sse_choice: usize,
    /// Tiles in view with drawn tiles under them after the last pass.
    pub(super) holding: BTreeSet<Coords>,
    /// Those of them that left the view since.
    pub(super) left_view: BTreeSet<Coords>,
    /// Per tile in view the `min_zoom` descent budget leaves out, the tiles
    /// drawn under it when it was left out and in every pass since: they
    /// stay drawn while it is left out and they are in view. One hidden as
    /// it left the view is not drawn again, as nothing descends there.
    pub(super) kept_under_budget_culled: BTreeMap<Coords, BTreeSet<Coords>>,
    /// Tiles kept drawn under a tile the descent budget left out, in any
    /// pass since they were last destroyed.
    pub(super) ever_kept_under_budget_culled: BTreeSet<Coords>,
    /// Tiles kept drawn outside the view since they were last destroyed.
    pub(super) ever_drawn_off_view: BTreeSet<Coords>,
    /// Tiles drawn standing in for a selected tile that failed for good, in
    /// any pass since they were last destroyed.
    pub(super) ever_kept_under_failed: BTreeSet<Coords>,
    /// Tiles drawn where [`KnownBug::StartsUnderAbsentBelowFailed`], masked,
    /// lets them be, since they were last destroyed: they started being
    /// drawn there, or stayed drawn there once a tile the descent budget
    /// left out stopped keeping them.
    pub(super) drawn_under_absent_below_failed: BTreeSet<Coords>,
    /// Rendered tiles whose features were built while the tile sat in the
    /// retention pool, as a worker parse that lands late builds them: they
    /// stay awake until the tile is pooled again.
    pub(super) built_while_pooled: BTreeSet<Entity>,
    /// Per selected tile that failed for good, the uppermost tiles under it
    /// that were loaded when it became so: they stand in for it while it
    /// stays selected.
    pub(super) kept_under_failed: BTreeMap<Coords, BTreeSet<Coords>>,
    /// Per entry of `kept_under_failed`, the tiles under it still building
    /// when it was taken.
    pub(super) building_under_failed: BTreeMap<Coords, BTreeSet<Coords>>,
    /// Per entry of `kept_under_failed`, its tiles that were hidden or
    /// pooled when it was taken, or left the view since.
    pub(super) kept_hidden: BTreeMap<Coords, BTreeSet<Coords>>,
    /// The layers added so far, each with its own ID.
    pub(super) added_layers: usize,
    /// Per tile, the layers whose data failed to load for it: it stays
    /// without them until it is built again.
    pub(super) failed_layers: BTreeMap<Entity, BTreeSet<String>>,
}

impl Explorer {
    pub(super) fn new(max_zoom: usize, budget: bool, masked: KnownBugs) -> Self {
        Self::with_variant(max_zoom, budget, Variant::default(), masked)
    }

    pub(super) fn with_variant(
        max_zoom: usize,
        budget: bool,
        variant: Variant,
        masked: KnownBugs,
    ) -> Self {
        let (mut app, scene) = setup();
        let config = traversal_config(&mut app, &scene);
        config.max_zoom = max_zoom;
        if variant.texturized {
            config.has_clamp_to_ground = true;
            config.overscaled_max_zoom = max_zoom;
        }
        if variant.min_zoom_budget {
            config.min_zoom = MIN_ZOOM;
            app.world_mut()
                .get_mut::<TileCacheManager>(scene.tile_cache_manager)
                .unwrap()
                .min_zoom_descent = MinZoomDescentBudget::with_limit(MIN_ZOOM_BUDGET);
        }
        app.init_resource::<LayerStore>();
        app.init_resource::<BatchTable>();
        app.init_resource::<VectorTileSourceCache>();
        app.init_resource::<ReserveEstimates>();
        app.insert_resource(MemoryLedger {
            budget_bytes: if variant.tight_budget {
                Some(TIGHT_BUDGET)
            } else {
                budget.then_some(u64::MAX)
            },
            ..Default::default()
        });
        let layer = app
            .world_mut()
            .spawn(LayerResources {
                layer_id: FIRST_LAYER.to_string(),
                source: scene.source,
                quadtree: scene.quadtree,
                tile_cache_manager: scene.tile_cache_manager,
            })
            .id();
        app.world_mut()
            .get_mut::<VectorTileSourceResources>(scene.source)
            .unwrap()
            .add_layer_ref(layer);
        // The SSE degrade is not modelled: the pressure only drives the load
        // gate.
        {
            let mut ledger = app.world_mut().resource_mut::<MemoryLedger>();
            ledger.max_sse_multiplier = ledger.min_sse_multiplier;
        }
        // At the start of each frame, as `MemoryPlugin` does.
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
                transfer_mesh,
                clear_caches,
                enforce_memory_budget,
                sync_retained_bytes,
                update_sse_pressure,
            )
                .chain()
                .after(update_tiles),
        );
        let mut explorer = Self {
            app,
            scene,
            max_sse_choices: vec![],
            masked,
            drawn: BTreeSet::new(),
            previous: BTreeSet::new(),
            reach: Reach::default(),
            probes: RefCell::default(),
            variant,
            camera: (0., false),
            max_sse_choice: 0,
            holding: BTreeSet::new(),
            left_view: BTreeSet::new(),
            kept_under_budget_culled: BTreeMap::new(),
            ever_kept_under_budget_culled: BTreeSet::new(),
            ever_drawn_off_view: BTreeSet::new(),
            ever_kept_under_failed: BTreeSet::new(),
            drawn_under_absent_below_failed: BTreeSet::new(),
            built_while_pooled: BTreeSet::new(),
            kept_under_failed: BTreeMap::new(),
            building_under_failed: BTreeMap::new(),
            kept_hidden: BTreeMap::new(),
            added_layers: 0,
            failed_layers: BTreeMap::new(),
        };
        explorer.mock().layers = vec![FIRST_LAYER.to_string()];
        explorer.mock().loaded = Some(FxHashSet::default());
        explorer.mock().absent = all_tiles(max_zoom)
            .filter(|c| variant.is_absent_tile(*c, max_zoom))
            .collect();
        explorer.max_sse_choices = explorer.level_thresholds(max_zoom);
        let max_sse = explorer.config().1;
        explorer.set_max_sse(max_sse);
        explorer
    }

    /// Sets the max SSE the traversal uses: the source's, or the globe's for
    /// a texturized layer.
    pub(super) fn set_max_sse(&mut self, max_sse: f64) {
        set_max_sse(&mut self.app, &self.scene, max_sse);
        self.app.world_mut().resource_mut::<Globe>().max_sse = max_sse as f32;
    }

    /// Sets the memory budget to `bytes`, at least one, and returns it.
    pub(super) fn set_budget(&mut self, bytes: u64) -> u64 {
        let budget = bytes.max(1);
        self.app
            .world_mut()
            .resource_mut::<MemoryLedger>()
            .budget_bytes = Some(budget);
        budget
    }

    pub(super) fn look(&mut self, lng: f64, narrow: bool) {
        self.camera = (lng, narrow);
        look_with_fov(
            &mut self.app,
            &self.scene,
            lng,
            if narrow { 20. } else { 90. },
        );
        self.probes.borrow_mut().clear();
    }

    pub(super) fn mock(&mut self) -> &mut MockSource {
        self.app
            .world_mut()
            .get_mut::<TileSource>(self.scene.source)
            .unwrap()
            .into_inner()
            .0
            .as_any_mut()
            .downcast_mut::<MockSource>()
            .unwrap()
    }

    /// Max SSE values that select each zoom level in view, from the errors
    /// seen from the initial camera.
    pub(super) fn level_thresholds(&self, max_zoom: usize) -> Vec<f64> {
        let mut level_max = vec![0f64; max_zoom + 2];
        for c in all_tiles(max_zoom + 1) {
            if let Some(sse) = self.probe(c) {
                level_max[c.2] = level_max[c.2].max(sse);
            }
        }
        let mut choices = vec![0.];
        for z in (0..=max_zoom).rev() {
            choices.push((level_max[z] * level_max[z + 1]).sqrt());
        }
        choices.push(level_max[0] * 2.);
        choices
    }

    /// The tile's error, or `None` when it is out of view, by the frustum
    /// test the traversal uses for the layer.
    pub(super) fn probe(&self, c: Coords) -> Option<f64> {
        let probe = self.probe_full(c);
        let outside = if self.variant.texturized {
            probe.outside_texturized
        } else {
            probe.outside
        };
        (!probe.occluded && !outside).then_some(probe.sse)
    }

    pub(super) fn probe_full(&self, c: Coords) -> Probe {
        if let Some(probe) = self.probes.borrow().get(&c) {
            return *probe;
        }
        let probe = self.compute_probe(c);
        self.probes.borrow_mut().insert(c, probe);
        probe
    }

    pub(super) fn compute_probe(&self, (x, y, z): Coords) -> Probe {
        let world = self.app.world();
        let frustum = world.get::<CameraFrustum>(self.scene.camera).unwrap();
        let camera = world.get::<Transform>(self.scene.camera).unwrap();
        let occluder = world
            .get::<EllipsoidalOccluder>(self.scene.occluder)
            .unwrap();
        let tc = world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap();
        let coords = TileXYZ { x, y, z };
        let (max_height, min_height) = vector_tile_height_range(
            world.resource(),
            world.resource(),
            coords,
            self.variant.texturized,
        );
        let mut tile = VectorTile::new(coords, 0., 0.);
        tile.update_heights(max_height, min_height);
        tile.update_tile_occludee_point(&WGS84_64, occluder);
        let occluded = tile.is_occluded_by_horizon(occluder);
        let outside = !tile.is_root()
            && !frustum.intersection_with_aabb(&raise_aabb(tile.aabb(), tc.feature_height_margin));
        let outside_texturized = !tile.intersect_with_camera_frustum(frustum);
        let distance = tile.calc_distance_from_camera(camera, &WGS84_64);
        let fog = Fog {
            enabled: false,
            density: 0.,
            sse_factor: 1.,
        };
        let sse = tile.calc_sse(
            frustum,
            world.resource::<Window>(),
            &WGS84_64,
            64.,
            distance,
            &fog,
            DynamicSseTerm::NONE,
        );
        Probe {
            occluded,
            outside,
            outside_texturized,
            sse,
        }
    }

    pub(super) fn config(&self) -> (usize, f64) {
        let config = self
            .app
            .world()
            .get::<VectorTileSourceResources>(self.scene.source)
            .unwrap()
            .source_id
            .traversal_config();
        (config.max_zoom, config.max_sse() as f64)
    }

    pub(super) fn min_zoom(&self) -> usize {
        if self.variant.min_zoom_budget {
            MIN_ZOOM
        } else {
            0
        }
    }

    /// Whether the tile and every tile above it pass the culling.
    pub(super) fn is_in_view(&self, c: Coords) -> bool {
        ancestors_and_self(c).all(|a| self.probe(a).is_some())
    }

    /// Whether the layer draws the tile's area: in view, or for a texturized
    /// layer, anywhere before the horizon (the drape covers terrain outside
    /// the frustum too).
    pub(super) fn is_drawn_area(&self, c: Coords) -> bool {
        if self.variant.texturized {
            ancestors_and_self(c).all(|a| !self.probe_full(a).occluded)
        } else {
            self.is_in_view(c)
        }
    }

    pub(super) fn rendered_tiles(&self) -> Vec<(Coords, Entity)> {
        let world = self.app.world();
        let tc = world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap();
        let qt = world
            .get::<VectorTileQuadtree>(self.scene.quadtree)
            .unwrap();
        let mut tiles: Vec<(Coords, Entity)> = tc
            .rendered_tile_caches
            .iter()
            .map(|(handle, e)| {
                let c = qt.qt.get(*handle).unwrap().coords;
                ((c.x, c.y, c.z), *e)
            })
            .collect();
        tiles.sort();
        tiles
    }

    pub(super) fn renderables(&self, tile: Entity) -> Vec<Entity> {
        let world = self.app.world();
        world
            .get::<RenderedTile>(tile)
            .and_then(|t| t.feature_ids.as_ref())
            .map(|ids| {
                ids.iter()
                    .map(|id| world.get::<FeatureId>(*id).unwrap().0.unwrap())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(super) fn drawn_tiles(&self) -> BTreeSet<Coords> {
        let world = self.app.world();
        self.rendered_tiles()
            .into_iter()
            .filter(|(_, e)| {
                self.renderables(*e).iter().any(|r| {
                    world
                        .get::<RenderableFeature>(*r)
                        .is_some_and(|f| f.is_active())
                })
            })
            .map(|(c, _)| c)
            .collect()
    }

    pub(super) fn outstanding(&mut self) -> Vec<Coords> {
        let mock = self.mock();
        let loaded = mock.loaded.as_ref().unwrap();
        let requested: BTreeSet<Coords> = mock.requests.iter().map(|(c, _)| *c).collect();
        requested
            .into_iter()
            .filter(|c| {
                !loaded.contains(c) && !mock.failed.contains(c) && !mock.cancelled.contains(c)
            })
            .collect()
    }

    /// [`KnownBug::ParentDrawnOverKept`], masked: `c` is taken as the finest
    /// data (drawn, or without data at the source) over the tiles standing
    /// in for failed tiles under it.
    pub(super) fn is_parent_over_kept(&self, c: Coords, selection: &Target) -> bool {
        self.masked.masks(KnownBug::ParentDrawnOverKept) && selection.over_kept.contains(&c)
    }

    /// [`KnownBug::KeptHiddenNotRedrawn`], masked: `c` is under a tile that
    /// stands in for a failed tile but was not drawn (hidden, pooled, or
    /// with no features), so the tiles drawn under it are drawn in its
    /// stead.
    pub(super) fn is_under_hidden_kept(&self, c: Coords) -> bool {
        if !self.masked.masks(KnownBug::KeptHiddenNotRedrawn) {
            return false;
        }
        let empty = self.empty_built();
        ancestors_and_self(c).skip(1).any(|a| {
            self.kept_hidden.values().any(|hidden| hidden.contains(&a))
                || empty.contains(&a) && self.is_kept_under_failed(a)
        })
    }

    /// [`KnownBug::BuiltUnderFailed`], masked: `c` was still building when
    /// a tile above it that failed for good became selected.
    pub(super) fn is_built_under_failed(&self, c: Coords) -> bool {
        self.masked.masks(KnownBug::BuiltUnderFailed)
            && self
                .building_under_failed
                .values()
                .any(|building| building.contains(&c))
    }

    /// Whether `c` stays drawn under a tile the descent budget leaves out.
    pub(super) fn is_kept_under_budget_culled(&self, c: Coords) -> bool {
        self.kept_under_budget_culled
            .values()
            .any(|kept| kept.contains(&c))
    }

    /// Whether `c` stands in for a selected tile that failed for good.
    pub(super) fn is_kept_under_failed(&self, c: Coords) -> bool {
        self.kept_under_failed
            .values()
            .any(|kept| kept.contains(&c))
    }

    /// The tiles whose content is loaded and built: drawn, hidden or
    /// retained.
    pub(super) fn built_tiles(&self) -> BTreeSet<Coords> {
        let world = self.app.world();
        self.rendered_tiles()
            .into_iter()
            .filter(|(_, e)| world.get::<RenderedTile>(*e).unwrap().feature_ids.is_some())
            .map(|(c, _)| c)
            .collect()
    }

    /// The tiles whose content is loaded: built with every feature reported
    /// rendered, so drawn, hidden or retained.
    pub(super) fn loaded_tiles(&self) -> BTreeSet<Coords> {
        let world = self.app.world();
        let unreported: BTreeSet<Coords> = self.unreported().into_iter().map(|(c, _)| c).collect();
        self.rendered_tiles()
            .into_iter()
            .filter(|(c, e)| {
                world.get::<RenderedTile>(*e).unwrap().feature_ids.is_some()
                    && !unreported.contains(c)
            })
            .map(|(c, _)| c)
            .collect()
    }

    pub(super) fn unbuilt(&self) -> Vec<(Coords, Entity)> {
        let world = self.app.world();
        self.rendered_tiles()
            .into_iter()
            .filter(|(_, e)| world.get::<RenderedTile>(*e).unwrap().feature_ids.is_none())
            .collect()
    }

    pub(super) fn unreported(&self) -> Vec<(Coords, Entity)> {
        let world = self.app.world();
        self.rendered_tiles()
            .into_iter()
            .flat_map(|(c, e)| self.renderables(e).into_iter().map(move |r| (c, r)))
            .filter(|(_, r)| !world.get::<RenderableFeature>(*r).unwrap().is_rendered())
            .collect()
    }

    pub(super) fn construct(&mut self, tile: Entity) {
        let coords = self
            .rendered_tiles()
            .into_iter()
            .find(|(_, e)| *e == tile)
            .unwrap()
            .0;
        let world = self.app.world_mut();
        let handle = world.get::<RenderedTile>(tile).unwrap().tile_handle;
        if world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap()
            .retained
            .contains_key(&handle)
        {
            self.built_while_pooled.insert(tile);
        }
        world
            .entity_mut(tile)
            .insert((TileCost { cpu: 0, gpu_est: 1 }, VectorTileGpuCost::new(1)));
        self.spawn_features(coords, tile);
    }

    /// The worker's result for `held`, a tile's or a supplement's
    /// `RenderedTile` entity, arrives: one feature per layer of the build,
    /// but none of [`FIRST_LAYER`] in an empty tile.
    fn spawn_features(&mut self, coords: Coords, held: Entity) {
        let layers = self.mock().builds.remove(&held).unwrap();
        let is_empty = self.variant.is_empty_tile(coords);
        let features = layers
            .into_iter()
            .filter(|layer| !is_empty || layer != FIRST_LAYER)
            .map(|layer| self.spawn_feature(layer, held))
            .collect();
        self.app
            .world_mut()
            .get_mut::<RenderedTile>(held)
            .unwrap()
            .feature_ids = Some(features);
    }

    fn spawn_feature(&mut self, layer: String, held: Entity) -> Entity {
        let world = self.app.world_mut();
        let renderable = world
            .spawn(RenderableFeature::Point {
                coordinates: Default::default(),
                crs: Default::default(),
                active: false,
                material: Default::default(),
                transform: Default::default(),
                feature_id: Entity::PLACEHOLDER,
                render_info: PointRenderInformation::default(),
                geometry: Default::default(),
                feature_batch_id: 0,
                batch_length: 0,
            })
            .id();
        world
            .spawn((
                FeatureId(Some(renderable)),
                LayerId(layer),
                VectorTileFeatureMarker,
                OwningVectorTile(held),
            ))
            .id()
    }

    /// The tiles waiting for features of added layers, with the entities
    /// that hold them.
    pub(super) fn supplements(&self) -> Vec<(Coords, Entity, &TileSupplement)> {
        let tc = self
            .app
            .world()
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap();
        let qt = self
            .app
            .world()
            .get::<VectorTileQuadtree>(self.scene.quadtree)
            .unwrap();
        let mut supplements: Vec<_> = tc
            .rendered_tile_caches
            .iter()
            .flat_map(|(handle, tile)| {
                let c = qt.qt.get(*handle).unwrap().coords;
                tc.supplements
                    .of(handle)
                    .iter()
                    .map(move |s| ((c.x, c.y, c.z), *tile, s))
            })
            .collect();
        supplements.sort_by_key(|(c, _, s)| (*c, s.entity));
        supplements
    }

    /// The pending requests of the supplements, with their tile.
    pub(super) fn supplement_requests(&self) -> Vec<(Coords, Entity)> {
        let world = self.app.world();
        self.supplements()
            .into_iter()
            .filter_map(|(c, _, s)| Some((c, s.requester()?)))
            .filter(|(_, e)| {
                world
                    .get::<DataRequester>(*e)
                    .is_some_and(|dr| dr.is_pending())
            })
            .collect()
    }

    /// The supplements whose build is in flight, and the renderables of the
    /// built ones the frontend has not reported.
    pub(super) fn unbuilt_supplements(&mut self) -> Vec<(Coords, Entity)> {
        let held: Vec<_> = self
            .supplements()
            .into_iter()
            .map(|(c, _, s)| (c, s.entity))
            .collect();
        let builds = &self.mock().builds;
        held.into_iter()
            .filter(|(_, e)| builds.contains_key(e))
            .collect()
    }

    pub(super) fn unreported_supplements(&self) -> Vec<(Coords, Entity)> {
        let world = self.app.world();
        self.supplements()
            .into_iter()
            .flat_map(|(c, _, s)| self.renderables(s.entity).into_iter().map(move |r| (c, r)))
            .filter(|(_, r)| !world.get::<RenderableFeature>(*r).unwrap().is_rendered())
            .collect()
    }

    /// The data of a supplement arrives, unless the load gate is closed.
    pub(super) fn deliver_supplement(&mut self, requester: Entity) {
        if !self.is_load_gate_closed() {
            self.set_status(requester, DataRequesterStatus::Success);
        }
    }

    pub(super) fn fail_supplement(&mut self, requester: Entity) {
        let failed = self
            .supplements()
            .into_iter()
            .find(|(_, _, s)| s.requester() == Some(requester))
            .map(|(_, tile, s)| (tile, s.layer_ids.clone()))
            .unwrap();
        self.failed_layers
            .entry(failed.0)
            .or_default()
            .extend(failed.1);
        self.reach.supplement_failed = true;
        self.set_status(requester, DataRequesterStatus::Fail);
    }

    fn set_status(&mut self, requester: Entity, status: DataRequesterStatus) {
        self.app
            .world_mut()
            .get_mut::<DataRequester>(requester)
            .unwrap()
            .status = status;
    }

    pub(super) fn construct_supplement(&mut self, coords: Coords, held: Entity) {
        self.app
            .world_mut()
            .entity_mut(held)
            .insert((TileCost { cpu: 0, gpu_est: 1 }, VectorTileGpuCost::new(1)));
        self.spawn_features(coords, held);
    }

    /// A layer joins the source, as `prepare_layer_resource` has it.
    pub(super) fn add_layer(&mut self) -> String {
        self.added_layers += 1;
        let id = format!("added{}", self.added_layers);
        self.reach.added_while_building |= !self.unbuilt().is_empty();
        self.mock().layers.push(id.clone());
        let Scene {
            source,
            quadtree,
            tile_cache_manager,
            ..
        } = self.scene;
        let world = self.app.world_mut();
        let layer = world
            .spawn(LayerResources {
                layer_id: id.clone(),
                source,
                quadtree,
                tile_cache_manager,
            })
            .id();
        world
            .get_mut::<VectorTileSourceResources>(source)
            .unwrap()
            .add_layer_ref(layer);
        // Layers added between two passes come together.
        let mut layer_ids = world
            .entity_mut(source)
            .take::<AddedSourceLayers>()
            .map_or(vec![], |added| added.layer_ids);
        layer_ids.push(id.clone());
        world
            .entity_mut(source)
            .insert(AddedSourceLayers { layer_ids });
        id
    }

    /// Deletes the `i`-th layer of the source, but the last one left, as
    /// `delete_mvt_layer` does.
    pub(super) fn delete_layer(&mut self, i: u8) -> Option<String> {
        let mock = self.mock();
        if mock.layers.len() == 1 {
            return None;
        }
        let id = mock.layers.remove(i as usize % mock.layers.len());
        for layers in mock.builds.values_mut() {
            layers.retain(|l| *l != id);
        }
        for layers in self.failed_layers.values_mut() {
            layers.remove(&id);
        }
        let source = self.scene.source;
        if let Some(mut added) = self.app.world_mut().get_mut::<AddedSourceLayers>(source) {
            added.layer_ids.retain(|l| *l != id);
        }
        self.reach.deleted_while_waiting |= self
            .supplements()
            .iter()
            .any(|(_, _, s)| s.layer_ids.contains(&id));
        self.app
            .world_mut()
            .run_system_once_with(destroy_layer, id.clone())
            .unwrap();
        // A tile that had features of this layer only draws nothing now.
        self.drawn = self.drawn_tiles();
        for kept in self.kept_under_budget_culled.values_mut() {
            kept.retain(|k| self.drawn.contains(k));
        }
        Some(id)
    }

    pub(super) fn report(&mut self, renderable: Entity) {
        let mut feature = self
            .app
            .world_mut()
            .get_mut::<RenderableFeature>(renderable)
            .unwrap();
        if let RenderableFeature::Point { render_info, .. } = &mut *feature {
            render_info.is_rendered = true;
        }
    }

    /// Answers every outstanding request, and builds and reports every
    /// selected tile.
    pub(super) fn answer_everything(&mut self) {
        self.deliver_everything();
        self.build_everything();
    }

    pub(super) fn deliver_everything(&mut self) {
        for c in self.outstanding() {
            self.deliver(c);
        }
        for (_, requester) in self.supplement_requests() {
            self.deliver_supplement(requester);
        }
    }

    /// The data of `c` arrives, unless the load gate is closed: no request
    /// is dispatched then.
    pub(super) fn deliver(&mut self, c: Coords) {
        if !self.is_load_gate_closed() {
            self.mock().loaded.as_mut().unwrap().insert(c);
        }
    }

    pub(super) fn is_load_gate_closed(&self) -> bool {
        self.app.world().resource::<SsePressure>().load_gate_closed
    }

    /// Pooled tiles past their grace.
    pub(super) fn evictable_pooled(&self) -> usize {
        let world = self.app.world();
        let frame = world.resource::<FrameManager>().rendered_frame();
        world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap()
            .retained
            .values()
            .filter(|entry| is_evictable(entry.retained_at, frame))
            .count()
    }

    /// The usage the next frame reads: the credit for this frame's
    /// evictions lasts until the frame ends, and by then their deferred
    /// despawns have freed the same bytes.
    pub(super) fn hard_usage(&self) -> u64 {
        let world = self.app.world();
        let ledger = world.resource::<MemoryLedger>();
        ledger.hard_usage(world.resource::<BufferStore>().total_bytes() as u64)
            + ledger.pending_evicted_gpu_bytes
    }

    /// See [`Self::hard_usage`].
    pub(super) fn usage(&self) -> u64 {
        let world = self.app.world();
        let ledger = world.resource::<MemoryLedger>();
        ledger.usage(world.resource::<BufferStore>().total_bytes() as u64)
            + ledger.pending_evicted_gpu_bytes
    }

    /// Whether `enforce_memory_budget` evicts: over the budget, or above
    /// the eviction target while the load gate is closed.
    pub(super) fn needs_eviction(&self) -> bool {
        self.app
            .world()
            .resource::<MemoryLedger>()
            .needs_eviction(self.usage(), self.is_load_gate_closed())
    }

    /// Drawn tiles a texturized layer keeps under a tile outside the
    /// frustum, though they are not selected.
    pub(super) fn kept_off_view(&self, target: &BTreeSet<Coords>) -> BTreeSet<Coords> {
        self.drawn
            .iter()
            .copied()
            .filter(|c| {
                self.variant.texturized
                    && !target.contains(c)
                    && self.is_drawn_area(*c)
                    && ancestors_and_self(*c)
                        .skip(1)
                        .any(|a| self.probe_full(a).outside_texturized)
            })
            .collect()
    }

    pub(super) fn build_everything(&mut self) {
        for (_, tile) in self.unbuilt() {
            self.construct(tile);
        }
        for (c, held) in self.unbuilt_supplements() {
            self.construct_supplement(c, held);
        }
        for (_, renderable) in self.unreported() {
            self.report(renderable);
        }
        for (_, renderable) in self.unreported_supplements() {
            self.report(renderable);
        }
    }

    pub(super) fn needs_update(&self) -> bool {
        self.app
            .world()
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap()
            .needs_update
    }

    /// Built tiles that parse to no features.
    pub(super) fn empty_built(&self) -> BTreeSet<Coords> {
        let world = self.app.world();
        self.rendered_tiles()
            .into_iter()
            .filter(|(_, e)| {
                world
                    .get::<RenderedTile>(*e)
                    .unwrap()
                    .feature_ids
                    .as_ref()
                    .is_some_and(|ids| ids.is_empty())
            })
            .map(|(c, _)| c)
            .collect()
    }

    /// Records the tiles holding drawn tiles that left the view, and the
    /// state of their data when they come back.
    pub(super) fn record_reentries(&mut self) {
        for c in std::mem::take(&mut self.holding) {
            if !self.is_in_view(c) {
                self.left_view.insert(c);
            }
        }
        let back: Vec<Coords> = self
            .left_view
            .iter()
            .copied()
            .filter(|c| self.is_in_view(*c))
            .collect();
        if back.is_empty() {
            return;
        }
        let built: BTreeSet<Coords> = self
            .rendered_tiles()
            .into_iter()
            .filter(|(_, e)| {
                self.app
                    .world()
                    .get::<RenderedTile>(*e)
                    .unwrap()
                    .feature_ids
                    .is_some()
            })
            .map(|(c, _)| c)
            .collect();
        let outstanding = self.outstanding();
        for c in back {
            self.left_view.remove(&c);
            if built.contains(&c) {
                self.reach.reentered_built = true;
            } else if self.mock().loaded.as_ref().unwrap().contains(&c) {
                self.reach.reentered_ready_unbuilt = true;
            } else if outstanding.contains(&c) {
                self.reach.reentered_loading = true;
            } else {
                self.reach.reentered_unloaded = true;
            }
        }
    }

    pub(super) fn traverse_and_check(&mut self) -> Result<(), String> {
        self.record_reentries();
        let loaded_before = self.loaded_tiles();
        let building_before: BTreeSet<Coords> = self
            .rendered_tiles()
            .into_iter()
            .map(|(c, _)| c)
            .filter(|c| !loaded_before.contains(c))
            .collect();
        let needed_eviction = self.needs_eviction();
        let requested_before = self.mock().requests.len();
        let waiting: Vec<(Entity, usize)> = self
            .supplements()
            .iter()
            .map(|(_, tile, _)| (*tile, self.renderables(*tile).len()))
            .collect();
        let was_drawn = self.drawn_tiles();
        traverse(&mut self.app, &self.scene);
        self.record_supplements(&waiting, &was_drawn);
        self.check_layers()?;
        // Asking again for a loaded or failed tile fetches nothing.
        let mock = self.mock();
        let loaded = mock.loaded.as_ref().unwrap();
        let requested: BTreeSet<Coords> = mock.requests[requested_before..]
            .iter()
            .map(|(c, _)| *c)
            .filter(|c| mock.absent.contains(c) || !loaded.contains(c) && !mock.failed.contains(c))
            .collect();
        // A failed tile that is selected now and was not before became
        // selected through a change since the last pass (the camera, the
        // config, a failure), not through this pass, so the tiles loaded
        // before it are those loaded when it became selected. Those still
        // built and in view give it data, so the selection is taken again
        // with them: a tile whose children in view have no data but those
        // is not drawn as the finest data. A failed tile whose parent is
        // drawn as the finest data in its stead keeps nothing.
        let mut target = self.selection();
        let mut newly_selected = vec![];
        for &s in &target.failed {
            if let Entry::Vacant(entry) = self.kept_under_failed.entry(s) {
                entry.insert(uppermost_under(s, &loaded_before));
                self.building_under_failed
                    .insert(s, uppermost_under(s, &building_before));
                newly_selected.push(s);
            }
        }
        if !newly_selected.is_empty() {
            target = self.selection();
        }
        let stands_in: Vec<Coords> = target
            .failed
            .iter()
            .copied()
            .filter(|s| {
                !ancestors_and_self(*s)
                    .skip(1)
                    .any(|a| target.tiles.contains(&a))
            })
            .collect();
        self.kept_under_failed.retain(|s, _| stands_in.contains(s));
        self.building_under_failed
            .retain(|s, _| stands_in.contains(s));
        self.kept_hidden.retain(|s, _| stands_in.contains(s));
        let empty = self.empty_built();
        for s in newly_selected {
            if let Some(kept) = self.kept_under_failed.get(&s) {
                // A tile with no features is never drawn, so it is not hidden.
                let hidden: BTreeSet<Coords> = kept
                    .iter()
                    .copied()
                    .filter(|k| !self.drawn.contains(k) && !empty.contains(k))
                    .collect();
                self.kept_hidden.insert(s, hidden);
            }
        }
        // The tiles drawn when a tile is first left out stay drawn while it
        // stays left out.
        self.kept_under_budget_culled
            .retain(|c, _| target.budget_culled.contains(c));
        for &c in &target.budget_culled {
            if let Entry::Vacant(entry) = self.kept_under_budget_culled.entry(c) {
                let under: BTreeSet<Coords> = self
                    .drawn
                    .iter()
                    .copied()
                    .filter(|d| ancestors_and_self(*d).skip(1).any(|a| a == c))
                    .collect();
                entry.insert(under);
            }
        }
        let after = self.drawn_tiles();
        for kept in self.kept_under_budget_culled.values_mut() {
            kept.retain(|k| after.contains(k));
        }
        self.reach.kept_under_budget_culled |=
            after.iter().any(|c| self.is_kept_under_budget_culled(*c));
        let mut left_view = vec![];
        for (s, kept) in &self.kept_under_failed {
            for k in kept {
                if !after.contains(k) && !self.is_in_view(*k) {
                    left_view.push((*s, *k));
                }
            }
        }
        for (s, k) in left_view {
            self.kept_hidden.entry(s).or_default().insert(k);
        }
        let built = self.built_tiles();
        self.reach.kept_hidden |= self
            .kept_hidden
            .values()
            .flatten()
            .any(|k| built.contains(k) && self.is_in_view(*k));
        let before = std::mem::replace(&mut self.drawn, after.clone());
        let hidden = before.difference(&after).count();
        self.reach.passes += 1;
        self.reach.hidden += hidden;
        self.reach.hidden_max = self.reach.hidden_max.max(hidden);
        let previous = std::mem::replace(&mut self.previous, before.clone());
        self.record_reach(&previous, &before, &after, &target);
        self.holding = after
            .iter()
            .flat_map(|c| ancestors_and_self(*c).skip(1))
            .filter(|a| self.is_in_view(*a))
            .collect();
        // An empty tile reads as drawn whatever its target: it covers its
        // area where it is selected or stands in for selected tiles.
        let shown_empty: BTreeSet<Coords> = self
            .empty_built()
            .into_iter()
            .filter(|c| target.tiles.contains(c) || self.is_texturized_fallback(*c, &target.tiles))
            .collect();
        self.reach.empty_selected |= !shown_empty.is_empty();
        self.reach.root_held_unbuilt |= (target.tiles.contains(&ROOT)
            || self.is_texturized_fallback(ROOT, &target.tiles))
            && self
                .unbuilt()
                .iter()
                .chain(&self.unreported())
                .any(|(c, _)| *c == ROOT)
            && after.iter().any(|c| *c != ROOT);
        let absent = self.mock().absent.clone();
        let max_sse = self.config().1;
        self.reach.absent_hid_drawn |= before
            .difference(&after)
            .any(|d| self.is_drawn_area(*d) && target.is_under_absent_alone(*d));
        self.reach.stood_in_for_absent |= after.iter().any(|p| {
            target.tiles.contains(p)
                && self.probe(*p).is_some_and(|sse| sse > max_sse)
                && children(*p)
                    .iter()
                    .any(|c| absent.contains(c) && self.is_in_view(*c))
        });
        let failed = self.mock().failed.clone();
        let rendered: BTreeSet<Coords> =
            self.rendered_tiles().into_iter().map(|(c, _)| c).collect();
        self.reach.off_view_evicted |= self
            .ever_drawn_off_view
            .iter()
            .any(|c| !rendered.contains(c));
        self.ever_drawn_off_view.retain(|c| rendered.contains(c));
        self.ever_kept_under_failed.retain(|c| rendered.contains(c));
        self.drawn_under_absent_below_failed
            .retain(|c| rendered.contains(c));
        self.ever_kept_under_budget_culled
            .retain(|c| rendered.contains(c));
        let kept: Vec<Coords> = after
            .iter()
            .copied()
            .filter(|c| self.is_kept_under_budget_culled(*c))
            .collect();
        self.ever_kept_under_budget_culled.extend(kept);
        self.ever_drawn_off_view
            .extend(self.kept_off_view(&target.tiles));
        let kept: Vec<Coords> = after
            .iter()
            .copied()
            .filter(|c| self.is_kept_under_failed(*c))
            .collect();
        self.ever_kept_under_failed.extend(kept);
        for &c in &after {
            let starts_or_was_kept =
                !before.contains(&c) || self.ever_kept_under_budget_culled.contains(&c);
            if starts_or_was_kept && self.starts_under_absent_below_failed(c, &target, &failed) {
                self.drawn_under_absent_below_failed.insert(c);
            }
        }
        let world = self.app.world();
        let tc = world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap();
        self.built_while_pooled.retain(|tile| {
            world
                .get::<RenderedTile>(*tile)
                .is_some_and(|t| tc.retained.contains_key(&t.tile_handle))
        });
        self.check_traversal(
            &before,
            &after,
            &shown_empty,
            &requested,
            &target,
            &failed,
            &absent,
            needed_eviction,
        )
    }

    /// `waiting`: per tile that waited for features before the pass, how
    /// many it had.
    fn record_supplements(&mut self, waiting: &[(Entity, usize)], was_drawn: &BTreeSet<Coords>) {
        let tiles: BTreeMap<Entity, Coords> = self
            .rendered_tiles()
            .into_iter()
            .map(|(c, e)| (e, c))
            .collect();
        for (tile, features) in waiting {
            let Some(c) = tiles.get(tile) else {
                self.reach.destroyed_while_waiting = true;
                continue;
            };
            let joined = self.renderables(*tile).len() > *features;
            self.reach.joined_drawn |= joined && was_drawn.contains(c);
            self.reach.joined_empty |= joined && *features == 0;
        }
        let supplements = self.supplements();
        self.reach.two_supplements |= supplements.windows(2).any(|pair| pair[0].0 == pair[1].0);
        self.failed_layers
            .retain(|tile, _| tiles.contains_key(tile));
    }

    /// Whatever layers were added and deleted, and in whichever order their
    /// data came, after every pass:
    /// - a tile has at most one feature of each layer of the source, and none
    ///   of a deleted one;
    /// - a layer it was built without is on its way, or its data failed to
    ///   load;
    /// - its features are all drawn or none, and only rendered ones are;
    /// - a pooled tile waits for nothing: a revisit shows it whole;
    /// - every feature and request belongs to a tile that still exists.
    fn check_layers(&mut self) -> Result<(), String> {
        let layers = self.mock().layers.clone();
        let builds = self.mock().builds.clone();
        let world = self.app.world();
        let tc = world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap();
        let supplements = self.supplements();
        let mut held: BTreeSet<Entity> = supplements.iter().map(|(_, _, s)| s.entity).collect();
        let mut owned = BTreeSet::new();
        for e in held.clone() {
            let features = world.get::<RenderedTile>(e).unwrap().feature_ids.clone();
            owned.extend(features.unwrap_or_default());
        }
        for (c, tile) in self.rendered_tiles() {
            held.insert(tile);
            let rendered = world.get::<RenderedTile>(tile).unwrap();
            let waits: Vec<&String> = supplements
                .iter()
                .filter(|(_, t, _)| *t == tile)
                .flat_map(|(_, _, s)| &s.layer_ids)
                .collect();
            if tc.retained.contains_key(&rendered.tile_handle) && !waits.is_empty() {
                return Err(format!("incomplete tile pooled: {c:?} waits for {waits:?}"));
            }
            let features = rendered.feature_ids.clone().unwrap_or_default();
            owned.extend(features.iter().copied());
            let mut has: Vec<String> = features
                .iter()
                .map(|f| world.get::<LayerId>(*f).unwrap().0.clone())
                .collect();
            has.extend(builds.get(&tile).into_iter().flatten().cloned());
            for layer in &layers {
                let count = has.iter().filter(|l| *l == layer).count();
                let is_waiting = waits.contains(&layer);
                if count + usize::from(is_waiting) > 1 {
                    return Err(format!(
                        "layer built twice for a tile: {c:?} has {count} of {layer} (waiting: {is_waiting})"
                    ));
                }
                let is_left_out = layer == FIRST_LAYER && self.variant.is_empty_tile(c)
                    || self
                        .failed_layers
                        .get(&tile)
                        .is_some_and(|failed| failed.contains(layer));
                if count == 0 && !is_waiting && !is_left_out {
                    return Err(format!("layer missing from a tile: {c:?} has no {layer}"));
                }
            }
            if let Some(layer) = has.iter().find(|l| !layers.contains(l)) {
                return Err(format!("deleted layer still in a tile: {c:?} has {layer}"));
            }
            let states: Vec<(bool, bool)> = self
                .renderables(tile)
                .iter()
                .map(|r| {
                    let renderable = world.get::<RenderableFeature>(*r).unwrap();
                    (renderable.is_active(), renderable.is_rendered())
                })
                .collect();
            let drawn = states.iter().filter(|(active, _)| *active).count();
            if drawn > 0 && (drawn < states.len() || states.iter().any(|(_, built)| !built)) {
                return Err(format!(
                    "tile drawn in part: {c:?} draws {drawn} of {} features, rendered: {states:?}",
                    states.len()
                ));
            }
        }
        for e in world.iter_entities() {
            if e.contains::<Deleted>() {
                continue;
            }
            let is_orphan = e.contains::<RenderedTile>() && !held.contains(&e.id())
                || e.contains::<VectorTileFeatureMarker>() && !owned.contains(&e.id())
                || e.contains::<DataRequester>()
                    && !supplements
                        .iter()
                        .any(|(_, _, s)| s.requester() == Some(e.id()));
            if is_orphan {
                return Err(format!(
                    "left behind: {:?} belongs to no tile (a tile: {}, a feature: {})",
                    e.id(),
                    e.contains::<RenderedTile>(),
                    e.contains::<VectorTileFeatureMarker>()
                ));
            }
        }
        Ok(())
    }

    /// Once settled, no tile waits for a layer but those whose data failed.
    fn check_settled_layers(&self) -> Result<(), String> {
        for (c, tile, s) in self.supplements() {
            let failed = self.failed_layers.get(&tile);
            if s.requester().is_some() || failed.is_none() {
                return Err(format!(
                    "still waiting once settled: {c:?} waits for {:?}",
                    s.layer_ids
                ));
            }
        }
        Ok(())
    }

    pub(super) fn record_reach(
        &mut self,
        previous: &BTreeSet<Coords>,
        before: &BTreeSet<Coords>,
        after: &BTreeSet<Coords>,
        target: &Target,
    ) {
        let is_under = |c: Coords, a: Coords| ancestors_and_self(c).skip(1).any(|p| p == a);
        let has_selected_ancestor = |c: &Coords| {
            ancestors_and_self(*c)
                .skip(1)
                .any(|a| target.tiles.contains(&a))
        };
        let started: Vec<Coords> = after.difference(before).copied().collect();
        let kept_under_failed = after.iter().any(|c| self.is_kept_under_failed(*c));
        let absent = self.mock().absent.clone();
        let drawn_outside_frustum = self.variant.texturized
            && after.iter().any(|c| {
                let probe = self.probe_full(*c);
                probe.outside_texturized && !probe.occluded
            });
        let reach = &mut self.reach;
        reach.drawn_outside_frustum |= drawn_outside_frustum;
        reach.drawn |= !after.is_empty();
        reach.zoom_in_handover |= started
            .iter()
            .any(|c| before.iter().any(|d| is_under(*c, *d)));
        reach.zoom_out_handover |= started
            .iter()
            .any(|c| before.iter().any(|d| is_under(*d, *c)));
        reach.zoom_out_hold |= before.intersection(after).any(has_selected_ancestor);
        reach.zoom_out_after_first_draw |= before.difference(previous).any(has_selected_ancestor);
        reach.kept_under_failed |= kept_under_failed;
        let is_kept_under_absent = |c: &Coords| {
            ancestors_and_self(*c).skip(1).any(|f| {
                target.failed.contains(&f)
                    && ancestors_and_self(f)
                        .skip(1)
                        .any(|x| absent.contains(&x) && !target.is_under_failed(x))
            })
        };
        reach.kept_under_absent |= after.iter().any(is_kept_under_absent);
        reach.kept_released_under_absent |= before.difference(after).any(is_kept_under_absent);
        reach.budget_spent_in_view |= !target.budget_culled.is_empty();
        let world = self.app.world();
        reach.retained |= !world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap()
            .retained
            .is_empty();
    }

    /// [`KnownBug::StartsUnderAbsentBelowFailed`], masked: `c` is under a
    /// selected tile the source has no data for, below a tile under
    /// `min_zoom` that failed for good.
    pub(super) fn starts_under_absent_below_failed(
        &self,
        c: Coords,
        selection: &Target,
        failed: &FxHashSet<Coords>,
    ) -> bool {
        self.masked.masks(KnownBug::StartsUnderAbsentBelowFailed)
            && ancestors_and_self(c).any(|a| {
                selection.absent.contains(&a)
                    && ancestors_and_self(a)
                        .skip(1)
                        .any(|f| f.2 < self.min_zoom() && failed.contains(&f))
            })
    }

    /// A texturized tile stands in for selected tiles under it while they
    /// load, so it may be requested and drawn.
    pub(super) fn is_texturized_fallback(&self, c: Coords, target: &BTreeSet<Coords>) -> bool {
        self.variant.texturized
            && target
                .iter()
                .any(|t| ancestors_and_self(*t).skip(1).any(|a| a == c))
    }

    /// Invariants that hold after every pass.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn check_traversal(
        &self,
        before: &BTreeSet<Coords>,
        after: &BTreeSet<Coords>,
        // Selected tiles that parse to no features: they cover their area.
        shown_empty: &BTreeSet<Coords>,
        requested: &BTreeSet<Coords>,
        selection: &Target,
        failed: &FxHashSet<Coords>,
        // The tiles the source has no data for.
        absent: &FxHashSet<Coords>,
        // The memory budget needed eviction when the pass started.
        needed_eviction: bool,
    ) -> Result<(), String> {
        let target = &selection.tiles;
        for &c in after {
            if let Some(a) = ancestors_and_self(c).skip(1).find(|a| after.contains(a)) {
                return Err(format!(
                    "drawn twice in a pass: {c:?} is drawn under the drawn {a:?}"
                ));
            }
        }
        // Tiles kept drawn under a tile the descent budget leaves out are
        // hidden once outside the area the layer draws, as when the
        // traversal reaches them.
        for &c in after {
            if self.is_kept_under_budget_culled(c) && !self.is_drawn_area(c) {
                return Err(format!(
                    "kept off the drawn area: {c:?} stays drawn under a tile the descent budget leaves out, outside the drawn area"
                ));
            }
        }
        // A tile starts being drawn over drawn tiles still in view only when
        // it meets the error, on a zoom-out, or when it is selected and they
        // are kept under a selected tile that failed for good.
        let (max_zoom, max_sse) = self.config();
        for &p in after.difference(before) {
            let covered: Vec<Coords> = before
                .iter()
                .copied()
                .filter(|d| {
                    *d != p && ancestors_and_self(*d).any(|a| a == p) && self.is_drawn_area(*d)
                })
                .collect();
            // Kept under a failed tile, or under one without data at the
            // source that `p` stands in for.
            let replaces_kept_tiles = target.contains(&p)
                && covered.iter().all(|d| {
                    selection.is_under_failed(*d)
                        || ancestors_and_self(*d).any(|a| selection.absent.contains(&a))
                });
            // A texturized tile outside the frustum is selected whatever its
            // error.
            let is_selected_outside_frustum = self.variant.texturized
                && target.contains(&p)
                && self.probe_full(p).outside_texturized;
            if !covered.is_empty()
                && self.probe(p).is_none_or(|sse| sse > max_sse)
                && !replaces_kept_tiles
                && !self.is_parent_over_kept(p, selection)
                && !is_selected_outside_frustum
            {
                return Err(format!(
                    "coarser tile drawn too early: {p:?} replaced finer drawn tiles: {before:?}"
                ));
            }
        }
        // Tiles under a selected one may fill its area while it loads; under
        // a selected one that failed for good, the uppermost loaded tile on
        // each path stands in for it.
        for &c in after.difference(before) {
            if !ancestors_and_self(c).any(|a| target.contains(&a))
                && !self.is_kept_under_failed(c)
                && !self.is_built_under_failed(c)
                && !self.is_under_hidden_kept(c)
                && !self.is_parent_over_kept(c, selection)
                && !self.starts_under_absent_below_failed(c, selection, failed)
                && !self.is_texturized_fallback(c, target)
            {
                return Err(format!(
                    "drawn off the selection: {c:?} started being drawn, but the selection is {target:?}"
                ));
            }
        }
        for c in requested {
            if absent.contains(c) {
                return Err(format!(
                    "requested off the selection: {c:?} was requested, but the source has no data there"
                ));
            }
            if !target.contains(c)
                && !self.is_texturized_fallback(*c, target)
                && !self.is_parent_over_kept(*c, selection)
            {
                return Err(format!(
                    "requested off the selection: {c:?} was requested, but the selection is {target:?}"
                ));
            }
        }
        // Every pass, once eviction is needed and no evictable pooled tile
        // is left, the tiles kept only for an area outside the view go in the
        // same pass.
        // `enforce_memory_budget` evicting them right after the pooled tiles
        // is an implementation detail this check uses to make the rule
        // observable every pass.
        if needed_eviction {
            let usage = self.usage();
            let target_bytes = self.app.world().resource::<MemoryLedger>().evict_target();
            let kept = self.kept_off_view(target);
            if usage > target_bytes && self.evictable_pooled() == 0 && !kept.is_empty() {
                return Err(format!(
                    "evictable tiles kept over the budget (per pass): eviction is needed (usage {usage}, target {target_bytes}, load gate closed: {}), but {kept:?} stay kept outside the view",
                    self.is_load_gate_closed()
                ));
            }
        }
        let covers =
            |drawn: &BTreeSet<Coords>, c: Coords| ancestors_and_self(c).find(|a| drawn.contains(a));
        let shown: BTreeSet<Coords> = after.union(shown_empty).copied().collect();
        for c in all_tiles(max_zoom).filter(|c| c.2 == max_zoom) {
            // Tiles kept outside the view may be evicted over the budget.
            let evicted_off_view = needed_eviction && !self.is_in_view(c);
            if let Some(was) = covers(before, c)
                && covers(&shown, c).is_none()
                && !evicted_off_view
                && !ancestors_and_self(c)
                    .take_while(|a| *a != was)
                    .any(|a| failed.contains(&a))
                && !selection.is_under_absent_alone(c)
                && !ancestors_and_self(c).any(|a| self.is_parent_over_kept(a, selection))
                && self.is_drawn_area(c)
            {
                return Err(format!(
                    "hole in the drawn area: {c:?} in the drawn area lost its drawn {was:?}; drawn now: {after:?}"
                ));
            }
        }
        // Visited or pooled: `clear_caches` walks only the tiles the
        // traversal visited, not the pool, so a rendered tile in neither would
        // never leave the view, and one in both would be pooled twice.
        let world = self.app.world();
        let tc = world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap();
        let qt = world
            .get::<VectorTileQuadtree>(self.scene.quadtree)
            .unwrap();
        let sleeps = |e: Entity| {
            world.get::<Dormant>(e).is_some() || world.get::<DormantAfterCommit>(e).is_some()
        };
        // A pool entry is a cached tile (`retained ⊆ rendered_tile_caches`),
        // and the loop below keeps it out of the visited tiles.
        if let Some(handle) = tc
            .retained
            .keys()
            .find(|handle| !tc.rendered_tile_caches.contains_key(*handle))
        {
            return Err(format!(
                "tile neither visited nor pooled: pool entry {handle} has no cached tile"
            ));
        }
        for (handle, tile) in &tc.rendered_tile_caches {
            let active = tc.active_handles.contains(handle);
            let pooled = tc.retained.contains_key(handle);
            // The features of a tile in view are awake, or the feature
            // systems and the event commit would skip them; those of a
            // pooled tile sleep.
            let features = world
                .get::<RenderedTile>(*tile)
                .and_then(|t| t.feature_ids.clone())
                .unwrap_or_default();
            for feature in features {
                let renderable = world.get::<FeatureId>(feature).and_then(|id| id.0);
                for e in std::iter::once(feature).chain(renderable) {
                    if sleeps(e) != pooled && !(pooled && self.built_while_pooled.contains(tile)) {
                        let c = qt.qt.get(*handle).unwrap().coords;
                        return Err(format!(
                            "feature awake in the pool or asleep in view: a feature of {} {:?} {}",
                            if pooled { "pooled" } else { "visited" },
                            (c.x, c.y, c.z),
                            if pooled { "is awake" } else { "sleeps" }
                        ));
                    }
                }
            }
            if active == pooled {
                let c = qt.qt.get(*handle).unwrap().coords;
                return Err(format!(
                    "tile neither visited nor pooled, or both: rendered {:?} is {}",
                    (c.x, c.y, c.z),
                    if active {
                        "both visited and pooled"
                    } else {
                        "neither visited nor pooled"
                    }
                ));
            }
        }
        Ok(())
    }

    /// Answers everything until the view settles, then compares the drawn
    /// tiles with the selection.
    pub(super) fn check_settled(&mut self) -> Result<(), String> {
        let mut gate_closed = false;
        for _ in 0..12 {
            self.traverse_and_check()?;
            gate_closed |= self.is_load_gate_closed();
            self.answer_everything();
        }
        self.traverse_and_check()?;
        if gate_closed || self.needs_eviction() {
            // The load gate held data back, so the selection may not be
            // drawn: what is pooled or kept outside the view goes first, once
            // the tiles the last settling pass pooled are past their grace.
            for _ in 0..=MIN_RETAIN_FRAMES {
                self.traverse_and_check()?;
            }
            let evictable = self.evictable_pooled();
            let target = self.selection().tiles;
            let off_view = self.kept_off_view(&target);
            let ledger = self.app.world().resource::<MemoryLedger>();
            let (budget, target) = (ledger.budget_bytes.unwrap(), ledger.evict_target());
            let usage = self.usage();
            let gate_closed = self.is_load_gate_closed();
            self.reach.settled_gate_closed_in_band |=
                gate_closed && usage > target && usage <= budget;
            // Eviction runs over the budget, and down to the target while the
            // gate is closed: then nothing it may evict is left.
            if self.needs_eviction() && (evictable > 0 || !off_view.is_empty()) {
                return Err(format!(
                    "evictable tiles kept over the budget: usage {usage} (budget {budget}, target {target}, load gate closed: {gate_closed}) with {evictable} evictable pooled tiles and {off_view:?} kept outside the view"
                ));
            }
            return Ok(());
        }
        self.check_settled_layers()?;
        let selection = self.selection();
        let target = &selection.tiles;
        let failed = self.mock().failed.clone();
        // Under a failed selected tile, the uppermost loaded tiles stand in
        // for it, and nothing else is drawn there.
        let is_selected_or_kept = |c: &Coords| {
            target.contains(c)
                || self.is_kept_under_failed(*c)
                || self.is_built_under_failed(*c)
                || self.is_kept_under_budget_culled(*c) && self.is_drawn_area(*c)
                || self.is_under_hidden_kept(*c)
                || self.is_parent_over_kept(*c, &selection)
                || self.drawn_under_absent_below_failed.contains(c)
                    && self.starts_under_absent_below_failed(*c, &selection, &failed)
        };
        // A built tile with no features covers its area where it is
        // selected or stands in for a failed one, unless a masked bug took a
        // tile above it as the finest data or draws tiles under it instead.
        let shown: BTreeSet<Coords> = self
            .drawn
            .iter()
            .copied()
            .chain(self.empty_built().into_iter().filter(|c| {
                target.contains(c)
                    || self.is_kept_under_failed(*c)
                        && !ancestors_and_self(*c).any(|a| self.is_parent_over_kept(a, &selection))
                        && !self.drawn.iter().any(|d| {
                            ancestors_and_self(*d).skip(1).any(|a| a == *c)
                                && self.is_under_hidden_kept(*d)
                        })
            }))
            .collect();
        // A kept tile unloaded since (evicted, or destroyed once hidden out
        // of view) no longer stands in.
        let built = self.built_tiles();
        let empty = self.empty_built();
        let mut kept_missing = false;
        for (&s, kept) in &self.kept_under_failed {
            for k in kept {
                if !built.contains(k) || !self.is_in_view(*k) || shown.contains(k) {
                    continue;
                }
                let drawn_under = || {
                    self.drawn
                        .iter()
                        .any(|d| ancestors_and_self(*d).skip(1).any(|a| a == *k))
                };
                let hidden = self.masked.masks(KnownBug::KeptHiddenNotRedrawn)
                    && (self.kept_hidden.get(&s).is_some_and(|h| h.contains(k))
                        || empty.contains(k) && drawn_under());
                let under_parent =
                    ancestors_and_self(s).any(|a| self.is_parent_over_kept(a, &selection));
                kept_missing |= !(hidden || under_parent);
            }
        }
        if !target.is_subset(&shown) || kept_missing || !self.drawn.iter().all(is_selected_or_kept)
        {
            return Err(format!(
                "settled off the selection: settled on {:?}, but the selection is {target:?} with the failed {:?} keeping {:?} and the budget left out {:?}",
                self.drawn, selection.failed, self.kept_under_failed, self.kept_under_budget_culled
            ));
        }
        let (max_zoom, _) = self.config();
        for c in all_tiles(max_zoom).filter(|c| c.2 == max_zoom) {
            let drawn_over = ancestors_and_self(c).filter(|a| shown.contains(a)).count();
            // Failed for good, left out once the descent budget ran out, or
            // without data at the source.
            let has_no_data = ancestors_and_self(c).any(|a| {
                failed.contains(&a)
                    && !ancestors_and_self(c)
                        .any(|k| self.is_kept_under_failed(k) && shown.contains(&k))
                    || selection.budget_culled.contains(&a)
                    || selection.absent.contains(&a)
            });
            if drawn_over > 1 || (drawn_over == 0 && !has_no_data && self.is_drawn_area(c)) {
                return Err(format!(
                    "hole or double draw once settled: {c:?} is drawn by {drawn_over} tiles: {:?}",
                    self.drawn
                ));
            }
        }
        if self.variant.texturized {
            self.check_settled_drape(&selection)?;
        }
        if self.needs_update() {
            return Err(
                "not idle once settled: the settled view asks for another pass".to_string(),
            );
        }
        self.reach.evicted |= self.mock().evictions > 0;
        // Last: it runs another pass, and the reach stays that of the cases.
        if self.variant.texturized {
            let reach = self.reach;
            self.check_settled_drape_sources_stable()?;
            self.reach = reach;
        }
        Ok(())
    }

    /// Once settled, a pass with nothing changed changes no drape source and
    /// bumps no revision the drape resolve keys on: a change is signalled
    /// only when the recorded source differs after the pass, so the drape is
    /// not resolved again.
    pub(super) fn check_settled_drape_sources_stable(&mut self) -> Result<(), String> {
        let revision = self.app.world().resource::<VectorResolveRevision>().0;
        self.traverse_and_check()?;
        if self.app.world().resource::<VectorResolveRevision>().0 != revision {
            return Err(format!(
                "drape source changed once settled: a pass over the settled view changed a drape source; drawn: {:?}",
                self.drawn
            ));
        }
        Ok(())
    }

    /// Where the settled selection of a texturized layer draws nothing
    /// because the source has no data for a selected tile (or the finest
    /// data) and no tile above it stands in, a terrain tile drapes no scene
    /// of that tile or of one under it. The scene of a built strict ancestor
    /// of that tile may still be draped there, as a clamp-to-ground layer may
    /// fill such an area. A tile kept drawn under
    /// a selected tile that failed for good drapes where it is drawn, with
    /// the finer built scenes under it. With
    /// [`KnownBug::StartsUnderAbsentBelowFailed`] masked, nothing under a
    /// tile without data below a tile under `min_zoom` that failed for good
    /// is checked: the scenes drawn or pooled there drape until evicted.
    pub(super) fn check_settled_drape(&mut self, selection: &Target) -> Result<(), String> {
        let (max_zoom, _) = self.config();
        let failed = self.mock().failed.clone();
        let world = self.app.world();
        self.reach.settled_built_under_absent |= self.rendered_tiles().iter().any(|(c, e)| {
            world.get::<RenderedTile>(*e).unwrap().feature_ids.is_some()
                && self.is_drawn_area(*c)
                && selection.is_under_absent_alone(*c)
        });
        // A built tile with no features covers its area.
        let shown: BTreeSet<Coords> = self.drawn.union(&self.empty_built()).copied().collect();
        for c in all_tiles(max_zoom) {
            if !self.is_drawn_area(c) || !selection.is_under_absent_alone(c) {
                continue;
            }
            let absent = ancestors_and_self(c)
                .filter(|a| selection.absent.contains(a))
                .last()
                .unwrap();
            // Tiles kept drawn under a failed tile, and the finer built
            // scenes under them, drape where they are drawn. Under a tile
            // without data below a selected tile that failed for good, so do
            // the scenes of tiles kept there once they left the view (pooled
            // scenes under a failed tile drape until evicted).
            let is_kept = |s: Coords| {
                ancestors_and_self(s).any(|a| {
                    shown.contains(&a) && self.is_kept_under_failed(a)
                        || selection.is_under_failed(absent)
                            && self.ever_kept_under_failed.contains(&a)
                })
            };
            let under_absent: Vec<Coords> = draped(&self.app, &self.scene, c)
                .into_iter()
                .filter(|s| {
                    ancestors_and_self(*s).any(|a| a == absent)
                        && !is_kept(*s)
                        && !self.starts_under_absent_below_failed(*s, selection, &failed)
                })
                .collect();
            if !under_absent.is_empty() {
                return Err(format!(
                    "settled off the selection (drape): the terrain tile {c:?} drapes {under_absent:?}, but nothing is drawn under {absent:?}, which the source has no data for; drawn: {:?}",
                    self.drawn
                ));
            }
        }
        Ok(())
    }
}

/// Takes the layer down as `delete_mvt_layer` does.
#[allow(clippy::too_many_arguments)]
fn destroy_layer(
    In(id): In<String>,
    mut commands: Commands,
    mut layer_store: ResMut<LayerStore>,
    layers: Query<(Entity, &LayerResources)>,
    mut qts: Query<&mut VectorTileQuadtree>,
    mut tcs: Query<&mut TileCacheManager>,
    features: Query<(&FeatureId, &LayerId)>,
    batched_features: Query<&BatchedFeature>,
    mut rendered_tiles: Query<&mut RenderedTile>,
    mut sources: Query<&mut VectorTileSourceResources>,
    mut source_cache: ResMut<VectorTileSourceCache>,
) {
    layer_store.remove(&id);
    for (entity, resources) in &layers {
        if resources.layer_id != id {
            continue;
        }
        resources.destroy(
            entity,
            &LayerId(id.clone()),
            &mut commands,
            &mut qts,
            &mut tcs,
            &features,
            &batched_features,
            &mut rendered_tiles,
            &mut sources,
            &mut source_cache,
        );
        commands.entity(entity).despawn();
    }
}

/// Mirrors `navara_ecs::memory::sync_retained_bytes` for the vector pools:
/// the retention pools count as evictable, so the load gate reads the
/// resident footprint without them.
pub(super) fn sync_retained_bytes(
    vector: Query<&TileCacheManager>,
    mut ledger: ResMut<MemoryLedger>,
) {
    ledger.retained_evictable_bytes = vector
        .iter()
        .flat_map(|tc| tc.retained.values())
        .map(|entry| entry.cost.total())
        .sum();
}
