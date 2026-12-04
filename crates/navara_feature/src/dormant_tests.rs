//! The feature systems and the event commit cost what is in view: they skip
//! the features of tiles in the retention pool ([`Dormant`]), while every
//! change such a feature takes still reaches the frontend.

use bevy_app::{App, PostUpdate, Update};
use bevy_ecs::prelude::*;
use navara_core::CRS;
use navara_event_store::EventStore;
use navara_feature_component::{
    Dormant, DormantAfterCommit,
    batch::{BatchedFeature, FeatureBatchId, FeatureBatchIdMap, GlobalBatchIds},
    id::FeatureId,
    polygon::{PolygonMarker, UpdatePolygon},
    polyline::PolylineMarker,
    render::RenderableFeature,
};
use navara_layer::{LayerId, LayerStore};
use navara_material::{
    PolygonInternalMaterial, PolygonMaterial, PolylineInternalMaterial, PolylineMaterial,
};
use navara_math::{Transform, Vec3};
use navara_tile_component::{TerrainExaggeration, TerrainTileQuadtree};
use navara_worker::construct_polygon_batched_feature::{
    ConstructPolygonBatchedFeatureParameters, ConstructPolygonBatchedFeatureResult,
};
use navara_worker::construct_polyline_batched_feature::{
    ConstructPolylineBatchedFeatureParameters, ConstructPolylineBatchedFeatureResult,
};

use crate::{FeatureVisits, event::commit, polygon, polyline};

/// Features of tiles in the retention pool.
const POOLED: usize = 1000;
/// Features of tiles in view.
const IN_VIEW: usize = 5;

const OLD: u32 = 0x0000ff;
const NEW: u32 = 0x00ff00;

fn polygon_feature(active: bool, batched_feature: Entity) -> RenderableFeature {
    RenderableFeature::Polygon {
        coordinates: Vec3::ZERO,
        crs: CRS::Geocentric,
        active,
        material: PolygonMaterial {
            color: OLD,
            internal: Some(PolygonInternalMaterial {
                min_max_heights: vec![0., 0.],
            }),
            ..Default::default()
        },
        geometry: Default::default(),
        outline_geometry: None,
        transform: Transform::default(),
        feature_id: batched_feature,
        render_info: Default::default(),
        extent: None,
        bounding_sphere: None,
        feature_batch_id: 0,
        batch_length: 0,
    }
}

fn polyline_feature(active: bool, batched_feature: Entity) -> RenderableFeature {
    RenderableFeature::Polyline {
        coordinates: Vec3::ZERO,
        crs: CRS::Geocentric,
        active,
        material: PolylineMaterial {
            color: OLD,
            internal: Some(PolylineInternalMaterial {
                min_max_heights: vec![0., 0.],
            }),
            ..Default::default()
        },
        geometry: Default::default(),
        transform: Transform::default(),
        feature_id: batched_feature,
        render_info: Default::default(),
        extent: Default::default(),
        feature_batch_id: 0,
        batch_length: 0,
    }
}

pub(crate) fn batched_feature() -> impl Bundle {
    (
        LayerId("layer".to_string()),
        BatchedFeature::default(),
        FeatureBatchId(0),
        GlobalBatchIds::default(),
        FeatureId::default(),
    )
}

/// A transferred polygon feature: its batched feature and its renderable.
/// A dormant one belongs to a pooled tile.
fn spawn_polygon(world: &mut World, dormant: bool) -> (Entity, Entity) {
    let batched = world
        .spawn((PolygonMarker, PolygonMaterial::default(), batched_feature()))
        .id();
    let renderable = world
        .spawn((
            PolygonMarker,
            LayerId("layer".to_string()),
            polygon_feature(!dormant, batched),
        ))
        .id();
    world.get_mut::<FeatureId>(batched).unwrap().0 = Some(renderable);
    if dormant {
        world.entity_mut(batched).insert(Dormant);
        world.entity_mut(renderable).insert(Dormant);
    }
    (batched, renderable)
}

fn spawn_polyline(world: &mut World, dormant: bool) -> (Entity, Entity) {
    let batched = world
        .spawn((
            PolylineMarker,
            PolylineMaterial::default(),
            batched_feature(),
        ))
        .id();
    let renderable = world
        .spawn((
            PolylineMarker,
            LayerId("layer".to_string()),
            polyline_feature(!dormant, batched),
        ))
        .id();
    world.get_mut::<FeatureId>(batched).unwrap().0 = Some(renderable);
    if dormant {
        world.entity_mut(batched).insert(Dormant);
        world.entity_mut(renderable).insert(Dormant);
    }
    (batched, renderable)
}

pub(crate) fn feature_app() -> App {
    let mut app = App::new();
    app.init_resource::<FeatureBatchIdMap>()
        .init_resource::<LayerStore>()
        .init_resource::<FeatureVisits>()
        .init_resource::<TerrainExaggeration>()
        .init_resource::<EventStore>()
        .insert_resource(TerrainTileQuadtree::new_with_linear_qt());
    app
}

#[derive(Default, Debug, PartialEq)]
pub(crate) struct Emitted {
    pub(crate) added: Vec<Entity>,
    pub(crate) changed: Vec<Entity>,
}

pub(crate) fn take_emitted(app: &mut App) -> Emitted {
    let mut events = app.world_mut().resource_mut::<EventStore>();
    Emitted {
        added: std::mem::take(&mut events.renderable_feature_added),
        changed: std::mem::take(&mut events.renderable_feature_changed),
    }
}

fn color(app: &App, renderable: Entity) -> u32 {
    match app.world().get::<RenderableFeature>(renderable).unwrap() {
        RenderableFeature::Polygon { material, .. } => material.color,
        RenderableFeature::Polyline { material, .. } => material.color,
        _ => unreachable!(),
    }
}

#[test]
fn feature_systems_visit_only_the_features_of_tiles_in_view() {
    let mut app = feature_app();
    app.add_systems(
        Update,
        (
            polygon::system::transfer_batched_mesh,
            polygon::system::update_height_by_terrain,
            polyline::system::transfer_batched_mesh,
            polyline::system::update_height_by_terrain,
        ),
    );
    for i in 0..POOLED + IN_VIEW {
        spawn_polygon(app.world_mut(), i >= IN_VIEW);
        spawn_polyline(app.world_mut(), i >= IN_VIEW);
    }
    // The first frame starts constructing the features in view.
    app.update();
    app.update();

    *app.world_mut().resource_mut::<FeatureVisits>() = FeatureVisits::default();
    app.update();

    let visits = app.world().resource::<FeatureVisits>();
    let over: Vec<String> = [
        ("polygon transfer_batched_mesh", visits.polygon_transfer),
        ("polygon update_height_by_terrain", visits.polygon_height),
        ("polyline transfer_batched_mesh", visits.polyline_transfer),
        ("polyline update_height_by_terrain", visits.polyline_height),
    ]
    .into_iter()
    .filter(|(_, n)| *n != IN_VIEW)
    .map(|(system, n)| format!("{system} visited {n}"))
    .collect();
    assert!(over.is_empty(), "with {IN_VIEW} features in view: {over:?}");
}

/// The deactivation that pools a tile reaches the frontend in that frame; then
/// the commit no longer scans the features, until a change wakes them for a
/// frame.
#[test]
fn commit_emits_the_pooling_frame_and_then_skips_dormant_features() {
    let mut app = feature_app();
    app.add_systems(PostUpdate, commit);
    let (_, renderable) = spawn_polygon(app.world_mut(), false);
    app.update();
    assert_eq!(take_emitted(&mut app).added, vec![renderable]);

    // The tile enters the pool, as `clear_caches` hands it over.
    app.world_mut()
        .get_mut::<RenderableFeature>(renderable)
        .unwrap()
        .activate(false);
    app.world_mut()
        .entity_mut(renderable)
        .insert(DormantAfterCommit);
    app.update();
    assert_eq!(take_emitted(&mut app).changed, vec![renderable]);
    assert!(app.world().entity(renderable).contains::<Dormant>());
    assert!(
        !app.world()
            .entity(renderable)
            .contains::<DormantAfterCommit>()
    );

    // Not scanned while dormant.
    if let RenderableFeature::Polygon { material, .. } = app
        .world_mut()
        .get_mut::<RenderableFeature>(renderable)
        .unwrap()
        .into_inner()
    {
        material.color = NEW;
    }
    app.update();
    assert_eq!(take_emitted(&mut app), Emitted::default());
}

/// A layer update reaches a pooled polygon in the frontend at once: its
/// drape may still bake it while the tile is pooled.
#[test]
fn a_layer_update_of_a_dormant_polygon_is_emitted_and_it_stays_dormant() {
    let mut app = feature_app();
    app.add_systems(Update, polygon::system::update_polygon);
    app.add_systems(PostUpdate, commit);
    let (_, renderable) = spawn_polygon(app.world_mut(), true);
    app.update();
    take_emitted(&mut app);

    app.world_mut().spawn(UpdatePolygon {
        material: PolygonMaterial {
            color: NEW,
            ..Default::default()
        },
        feature_id: renderable,
    });
    app.update();

    assert_eq!(color(&app, renderable), NEW);
    assert_eq!(take_emitted(&mut app).changed, vec![renderable]);
    assert!(app.world().entity(renderable).contains::<Dormant>());
}

/// A construction that lands while its tile is pooled is handed over at once
/// and reaches the frontend as an add, then sleeps with the tile.
#[test]
fn a_construction_landing_for_a_dormant_feature_is_transferred() {
    let mut app = feature_app();
    app.add_systems(Update, polygon::system::transfer_batched_mesh);
    app.add_systems(PostUpdate, commit);
    let batched = app
        .world_mut()
        .spawn((
            PolygonMarker,
            PolygonMaterial::default(),
            batched_feature(),
            Dormant,
        ))
        .id();
    let task = app
        .world_mut()
        .spawn((
            ConstructPolygonBatchedFeatureParameters {
                batched_feature: batched,
                flat: false,
                tile_extent: None,
            },
            ConstructPolygonBatchedFeatureResult {
                extent: None,
                geometry: Default::default(),
                outline_geometry: None,
                rtc_translation: None,
            },
        ))
        .id();
    app.world_mut()
        .get_mut::<BatchedFeature>(batched)
        .unwrap()
        .construct_polygon_feature = Some(task);

    app.update();

    let renderable = app
        .world()
        .get::<FeatureId>(batched)
        .unwrap()
        .0
        .expect("the landed construction is transferred while the tile is pooled");
    assert_eq!(take_emitted(&mut app).added, vec![renderable]);
    assert!(app.world().entity(renderable).contains::<Dormant>());
}

/// The polyline twin of
/// [`a_construction_landing_for_a_dormant_feature_is_transferred`].
#[test]
fn a_construction_landing_for_a_dormant_polyline_is_transferred() {
    let mut app = feature_app();
    app.add_systems(Update, polyline::system::transfer_batched_mesh);
    app.add_systems(PostUpdate, commit);
    let batched = app
        .world_mut()
        .spawn((
            PolylineMarker,
            PolylineMaterial::default(),
            batched_feature(),
            Dormant,
        ))
        .id();
    let task = app
        .world_mut()
        .spawn((
            ConstructPolylineBatchedFeatureParameters {
                batched_feature: batched,
                flat: false,
                tile_extent: None,
            },
            ConstructPolylineBatchedFeatureResult {
                extent: Default::default(),
                geometry: Default::default(),
            },
        ))
        .id();
    app.world_mut()
        .get_mut::<BatchedFeature>(batched)
        .unwrap()
        .construct_polyline_feature = Some(task);

    app.update();

    let renderable = app
        .world()
        .get::<FeatureId>(batched)
        .unwrap()
        .0
        .expect("the landed construction is transferred while the tile is pooled");
    assert_eq!(take_emitted(&mut app).added, vec![renderable]);
    assert!(app.world().entity(renderable).contains::<Dormant>());
}

/// A feature pooled before its construction started gets it once its tile is
/// in view again.
#[test]
fn a_woken_feature_starts_its_construction() {
    let mut app = feature_app();
    app.add_systems(Update, polygon::system::transfer_batched_mesh);
    let batched = app
        .world_mut()
        .spawn((
            PolygonMarker,
            PolygonMaterial::default(),
            batched_feature(),
            Dormant,
        ))
        .id();
    app.update();
    app.update();

    app.world_mut().entity_mut(batched).remove::<Dormant>();
    app.update();

    assert!(
        app.world()
            .get::<BatchedFeature>(batched)
            .unwrap()
            .construct_polygon_feature
            .is_some()
    );
}
