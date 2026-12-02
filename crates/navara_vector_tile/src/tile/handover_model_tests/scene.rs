//! The app the traces drive: the scene of `keep_drawn_descendants_tests`
//! with a camera that sees exactly the model's tiles, `clear_caches` after
//! the traversal and a memory budget nothing exceeds.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use bevy_app::{App, Update};
use bevy_ecs::prelude::*;
use navara_camera::CameraFrustum;
use navara_core::{WGS84_64, WGS84_A_64};
use navara_feature_component::{
    id::FeatureId,
    render::{PointRenderInformation, RenderableFeature},
};
use navara_layer::{LayerId, LayerStore};
use navara_math::{Transform, Vec3};
use navara_memory::MemoryLedger;
use navara_occluder::ellipsoidal_occluder::EllipsoidalOccluder;
use navara_tile_component::VectorTileQuadtree;

use crate::{
    VectorTileFeatureMarker,
    layer::{resource::LayerResources, tile_cache_manager::TileCacheManager},
    source::TileSource,
    tile::render::RenderedTile,
    tile::system::keep_drawn_descendants_tests::{
        Coords, MockSource, Scene, set_max_sse, setup, traverse,
    },
    tile::system::{clear_caches, update_tiles},
};

/// The model's tile ids, in order: the root, one z1 tile and its two z2
/// children.
pub(super) const TILES: [Coords; 4] = [(0, 0, 0), (1, 0, 1), (2, 1, 2), (3, 1, 2)];
const MAX_ZOOM: usize = 2;
/// The point the camera looks down at: inside `(1, 0, 1)`, on the boundary
/// of its children `(2, 1, 2)` and `(3, 1, 2)`.
const LOOK_AT_DEG: (f64, f64) = (90., 40.);
const ALTITUDE: f64 = WGS84_A_64 * 0.3;
const FOV_DEG: f64 = 40.;
const LAYER: &str = "test";

/// The model id of a tile; a tile outside the model gets a distinct id
/// above 1000, so a divergence shows it.
pub(super) fn model_id((x, y, z): Coords) -> i64 {
    TILES
        .iter()
        .position(|t| *t == (x, y, z))
        .map_or(1000 + (z * 100 + y * 10 + x) as i64, |i| i as i64)
}

pub(super) struct Tiles {
    app: App,
    scene: Scene,
    /// The drawn tiles after the last pass: the rule holds per pass.
    pub(super) drawn_after_pass: BTreeSet<i64>,
}

impl Tiles {
    /// Every model tile is pending until delivered. The mock registers no
    /// requested tile with the cache manager, so the cleanup never cancels
    /// a request: the model has no cancellation.
    pub(super) fn new() -> Self {
        let (mut app, scene) = setup();
        app.init_resource::<LayerStore>();
        app.insert_resource(MemoryLedger {
            budget_bytes: Some(u64::MAX),
            ..Default::default()
        });
        let world = app.world_mut();
        world.spawn(LayerResources {
            layer_id: LAYER.to_string(),
            source: scene.source,
            quadtree: scene.quadtree,
            tile_cache_manager: scene.tile_cache_manager,
        });
        let (lng, lat) = (LOOK_AT_DEG.0.to_radians(), LOOK_AT_DEG.1.to_radians());
        let up = Vec3::new(lat.cos() * lng.cos(), lat.cos() * lng.sin(), lat.sin());
        let position = up * (WGS84_A_64 + ALTITUDE);
        let transform = Transform::from_translation(position).looking_at(Vec3::ZERO, Vec3::Z);
        // The frustum ends just below the ground, so it reaches no tile on the
        // far side of the globe.
        let frustum = CameraFrustum::new(&transform, 0.1, ALTITUDE * 1.1, FOV_DEG.to_radians(), 1.);
        world.entity_mut(scene.camera).insert((transform, frustum));
        world
            .entity_mut(scene.occluder)
            .insert(EllipsoidalOccluder::new(&position, WGS84_64));
        app.add_systems(Update, clear_caches.after(update_tiles));
        let mut tiles = Self {
            app,
            scene,
            drawn_after_pass: BTreeSet::new(),
        };
        tiles.mock().pending.extend(TILES);
        tiles
    }

    fn mock(&mut self) -> &mut MockSource {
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

    pub(super) fn set_level(&mut self, level: usize) {
        set_max_sse(&mut self.app, &self.scene, level_max_sse()[level]);
    }

    pub(super) fn pass(&mut self) -> Result<(), String> {
        traverse(&mut self.app, &self.scene);
        if self.mock().evictions > 0 {
            return Err("a tile was evicted; the model evicts nothing".to_string());
        }
        self.drawn_after_pass = self.drawn();
        Ok(())
    }

    fn rendered_tile(&self, c: Coords) -> Option<Entity> {
        let world = self.app.world();
        let qt = world.get::<VectorTileQuadtree>(self.scene.quadtree)?;
        let handle = qt.qt.leaf(c)?.handle();
        world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)?
            .rendered_tile_caches
            .get(&handle)
            .copied()
    }

    fn renderables(&self, tile: Entity) -> Vec<Entity> {
        let world = self.app.world();
        let mut renderables = vec![];
        if let Some(ids) = world
            .get::<RenderedTile>(tile)
            .and_then(|t| t.feature_ids.as_ref())
        {
            for id in ids {
                renderables.push(world.get::<FeatureId>(*id).unwrap().0.unwrap());
            }
        }
        renderables
    }

    /// The tiles whose features are active and reported rendered.
    pub(super) fn drawn(&self) -> BTreeSet<i64> {
        let world = self.app.world();
        let qt = world
            .get::<VectorTileQuadtree>(self.scene.quadtree)
            .unwrap();
        let mut drawn = BTreeSet::new();
        for entity in world
            .get::<TileCacheManager>(self.scene.tile_cache_manager)
            .unwrap()
            .rendered_tile_caches
            .values()
        {
            let Some(tile) = world.get::<RenderedTile>(*entity) else {
                continue;
            };
            let is_drawn = self.renderables(*entity).iter().any(|r| {
                let feature = world.get::<RenderableFeature>(*r).unwrap();
                feature.is_active() && feature.is_rendered()
            });
            if is_drawn {
                let c = qt.qt.get(tile.tile_handle).unwrap().coords;
                drawn.insert(model_id((c.x, c.y, c.z)));
            }
        }
        drawn
    }

    /// The data of a requested tile arrives.
    pub(super) fn deliver(&mut self, c: Coords) -> Result<(), String> {
        let mock = self.mock();
        if !mock.requests.iter().any(|(r, _)| *r == c) {
            return Err(format!(
                "deliver {c:?}: the model requested it, the implementation did not"
            ));
        }
        mock.pending.remove(&c);
        Ok(())
    }

    /// The frontend builds the features of a tile the traversal spawned.
    pub(super) fn construct(&mut self, c: Coords) -> Result<(), String> {
        let Some(tile) = self.rendered_tile(c) else {
            return Err(format!(
                "construct {c:?}: the model asked for it, the implementation did not"
            ));
        };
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
        let feature = world
            .spawn((
                FeatureId(Some(renderable)),
                LayerId(LAYER.to_string()),
                VectorTileFeatureMarker,
            ))
            .id();
        world.get_mut::<RenderedTile>(tile).unwrap().feature_ids = Some(vec![feature]);
        Ok(())
    }

    /// The frontend reports the constructed features rendered.
    pub(super) fn report(&mut self, c: Coords) -> Result<(), String> {
        let Some(tile) = self.rendered_tile(c) else {
            return Err(format!(
                "report {c:?}: the implementation has no tile to report"
            ));
        };
        for renderable in self.renderables(tile) {
            if let RenderableFeature::Point { render_info, .. } = &mut *self
                .app
                .world_mut()
                .get_mut::<RenderableFeature>(renderable)
                .unwrap()
            {
                render_info.is_rendered = true;
            }
        }
        Ok(())
    }

    /// Delivers, builds and reports everything requested, as a settled
    /// frontend does.
    pub(super) fn settle_frontend(&mut self) {
        for c in TILES {
            if self.mock().requests.iter().any(|(r, _)| *r == c) {
                self.mock().pending.remove(&c);
            }
            if let Some(tile) = self.rendered_tile(c)
                && self.renderables(tile).is_empty()
            {
                self.construct(c).unwrap();
                self.report(c).unwrap();
            }
        }
    }

    /// The SSE of each model tile after a pass with every tile loaded, and
    /// the tiles that pass visited: the ones in view.
    fn probe() -> ([f64; 4], BTreeSet<Coords>) {
        let mut tiles = Tiles::new();
        tiles.mock().pending.clear();
        tiles.pass().unwrap();
        let world = tiles.app.world();
        let qt = world
            .get::<VectorTileQuadtree>(tiles.scene.quadtree)
            .unwrap();
        let tile = |c: Coords| qt.qt.leaf(c).and_then(|n| qt.qt.get(n.handle()));
        let frame = tile(TILES[0]).unwrap().visited_at;
        let mut visited = BTreeSet::new();
        for z in 0..=MAX_ZOOM + 1 {
            for x in 0..1 << z {
                for y in 0..1 << z {
                    if tile((x, y, z)).is_some_and(|t| t.visited_at == frame) {
                        visited.insert((x, y, z));
                    }
                }
            }
        }
        (TILES.map(|c| tile(c).unwrap().sse), visited)
    }
}

/// The max SSE selecting each level: between that level's error and the
/// coarser one's, measured once on a probe app.
pub(super) fn level_max_sse() -> &'static [f64; 3] {
    static LEVELS: OnceLock<[f64; 3]> = OnceLock::new();
    LEVELS.get_or_init(|| {
        let (sse, visited) = Tiles::probe();
        assert_eq!(
            visited,
            TILES.into_iter().collect(),
            "the view must hold the model's tiles and no other"
        );
        assert!(
            sse[2] == sse[3] && sse[2] < sse[1] && sse[1] < sse[0],
            "{sse:?}"
        );
        [sse[0] * 2., (sse[0] + sse[1]) / 2., (sse[1] + sse[2]) / 2.]
    })
}
