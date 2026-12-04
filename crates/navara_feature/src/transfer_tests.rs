//! Polygon and polyline `transfer_batched_mesh` start a feature's
//! construction once, wait for the worker, and hand its result over as a
//! `RenderableFeature`.

use bevy_app::{App, Update};
use bevy_ecs::prelude::*;
use navara_core::{Angle, Extent};
use navara_feature_component::{
    batch::BatchedFeature,
    id::FeatureId,
    polygon::PolygonMarker,
    polyline::PolylineMarker,
    render::{PolygonRenderInformation, PolylineRenderInformation, RenderableFeature},
};
use navara_material::{PolygonMaterial, PolylineMaterial};
use navara_tile_component::OverscaledTileHandle;
use navara_worker::construct_polygon_batched_feature::{
    ConstructPolygonBatchedFeatureParameters, ConstructPolygonBatchedFeatureResult,
};
use navara_worker::construct_polyline_batched_feature::{
    ConstructPolylineBatchedFeatureParameters, ConstructPolylineBatchedFeatureResult,
};

use crate::dormant_tests::{batched_feature, feature_app};
use crate::{polygon, polyline};

/// About Tokyo, 0.01 rad wide.
fn extent() -> Extent<f64, navara_core::Radians> {
    Extent {
        west: Angle::new(2.437),
        south: Angle::new(0.622),
        east: Angle::new(2.447),
        north: Angle::new(0.632),
    }
}

/// A polygon in view whose construction task is spawned; with a `result`, the
/// worker has answered.
fn polygon_with_task(
    app: &mut App,
    clamp_to_ground: bool,
    tiled: bool,
    result: Option<ConstructPolygonBatchedFeatureResult>,
) -> Entity {
    let world = app.world_mut();
    let batched = world
        .spawn((
            PolygonMarker,
            PolygonMaterial {
                clamp_to_ground,
                ..Default::default()
            },
            batched_feature(),
        ))
        .id();
    if tiled {
        world
            .entity_mut(batched)
            .insert(OverscaledTileHandle::new(0));
    }
    let mut task = world.spawn(ConstructPolygonBatchedFeatureParameters {
        batched_feature: batched,
        flat: false,
        tile_extent: None,
    });
    if let Some(result) = result {
        task.insert(result);
    }
    let task = task.id();
    world
        .get_mut::<BatchedFeature>(batched)
        .unwrap()
        .construct_polygon_feature = Some(task);
    batched
}

fn polyline_with_task(
    app: &mut App,
    clamp_to_ground: bool,
    tiled: bool,
    result: Option<ConstructPolylineBatchedFeatureResult>,
) -> Entity {
    let world = app.world_mut();
    let batched = world
        .spawn((
            PolylineMarker,
            PolylineMaterial {
                clamp_to_ground,
                ..Default::default()
            },
            batched_feature(),
        ))
        .id();
    if tiled {
        world
            .entity_mut(batched)
            .insert(OverscaledTileHandle::new(0));
    }
    let mut task = world.spawn(ConstructPolylineBatchedFeatureParameters {
        batched_feature: batched,
        flat: false,
        tile_extent: None,
    });
    if let Some(result) = result {
        task.insert(result);
    }
    let task = task.id();
    world
        .get_mut::<BatchedFeature>(batched)
        .unwrap()
        .construct_polyline_feature = Some(task);
    batched
}

fn polygon_result() -> ConstructPolygonBatchedFeatureResult {
    ConstructPolygonBatchedFeatureResult {
        extent: Some(extent()),
        geometry: Default::default(),
        outline_geometry: None,
        rtc_translation: None,
    }
}

fn polyline_result() -> ConstructPolylineBatchedFeatureResult {
    ConstructPolylineBatchedFeatureResult {
        extent: extent(),
        geometry: Default::default(),
    }
}

fn renderable(app: &App, batched: Entity) -> Option<&RenderableFeature> {
    let renderable = app.world().get::<FeatureId>(batched).unwrap().0?;
    app.world().get::<RenderableFeature>(renderable)
}

fn polygon_render_info(app: &App, batched: Entity) -> &PolygonRenderInformation {
    match renderable(app, batched) {
        Some(RenderableFeature::Polygon { render_info, .. }) => render_info,
        other => panic!("not a transferred polygon: {other:?}"),
    }
}

fn polyline_render_info(app: &App, batched: Entity) -> &PolylineRenderInformation {
    match renderable(app, batched) {
        Some(RenderableFeature::Polyline { render_info, .. }) => render_info,
        other => panic!("not a transferred polyline: {other:?}"),
    }
}

/// A feature whose construction is still in a worker is neither transferred
/// nor given a second task.
#[test]
fn a_feature_waits_for_its_construction_in_flight() {
    let mut app = feature_app();
    app.add_systems(
        Update,
        (
            polygon::system::transfer_batched_mesh,
            polyline::system::transfer_batched_mesh,
        ),
    );
    let polygon = polygon_with_task(&mut app, false, false, None);
    let polyline = polyline_with_task(&mut app, false, false, None);

    app.update();

    assert!(renderable(&app, polygon).is_none());
    assert!(renderable(&app, polyline).is_none());
    let world = app.world_mut();
    assert_eq!(
        world
            .query::<&ConstructPolygonBatchedFeatureParameters>()
            .iter(world)
            .count(),
        1
    );
    assert_eq!(
        world
            .query::<&ConstructPolylineBatchedFeatureParameters>()
            .iter(world)
            .count(),
        1
    );
}

/// A tile's feature clamped to the ground is draped (baked into the terrain
/// tiles); one that is not clamped, or not of a tile, is drawn as a mesh.
#[test]
fn a_transferred_feature_is_draped_only_when_clamped_and_tiled() {
    let mut app = feature_app();
    app.add_systems(
        Update,
        (
            polygon::system::transfer_batched_mesh,
            polyline::system::transfer_batched_mesh,
        ),
    );
    let cases = [
        (true, true, true),
        (false, true, false),
        (true, false, false),
    ];
    let features: Vec<_> = cases
        .iter()
        .map(|&(clamp, tiled, _)| {
            (
                polygon_with_task(&mut app, clamp, tiled, Some(polygon_result())),
                polyline_with_task(&mut app, clamp, tiled, Some(polyline_result())),
            )
        })
        .collect();

    app.update();

    for (&(clamp, tiled, draped), &(polygon, polyline)) in cases.iter().zip(&features) {
        let case = format!("clamp_to_ground {clamp}, tiled {tiled}");
        assert_eq!(
            polygon_render_info(&app, polygon).should_be_texturized,
            draped,
            "polygon, {case}"
        );
        assert_eq!(
            polyline_render_info(&app, polyline).should_be_texturized,
            draped,
            "polyline, {case}"
        );
    }
}

/// The center of a polygon's bounding box lies below the ellipsoid surface
/// of its extent, so its signed distance from that surface is negative.
#[test]
fn a_transferred_polygon_s_center_lies_below_the_surface() {
    let mut app = feature_app();
    app.add_systems(Update, polygon::system::transfer_batched_mesh);
    let polygon = polygon_with_task(&mut app, false, false, Some(polygon_result()));

    app.update();

    let distance = polygon_render_info(&app, polygon)
        .distance_to_center_from_ellipsoid_surface
        .expect("a polygon with an extent has a center");
    assert!(distance < 0., "distance {distance}");
}
