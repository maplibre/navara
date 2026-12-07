#![doc = include_str!("../README.md")]

use bevy_app::{App, Plugin, PostUpdate, PreUpdate, Update};
use bevy_ecs::schedule::{IntoScheduleConfigs, SystemSet};
use bevy_ecs::system::{Res, ResMut};
use navara_feature_component::batch::{BatchTable, FeatureBatchIdMap};
use navara_geometry::PolygonResource;
use navara_memory::{MemoryAccountingSet, MemoryLedger};
use navara_tile::TileSet;

/// Publishes the `BatchTable`'s attribute-table bytes (invisible to
/// `BufferStore`) into the memory ledger, so the budget, eviction, and
/// SSE-pressure degrade see them.
fn sync_batch_table_bytes(batch_table: Res<BatchTable>, mut ledger: ResMut<MemoryLedger>) {
    ledger.external_cpu_bytes = batch_table.total_bytes() as u64;
}

mod billboard;
#[cfg(test)]
mod dormant_tests;
mod event;
mod geometry;
mod model;
mod point;
mod polygon;
mod polyline;
mod scatter;
mod text;
#[cfg(test)]
mod transfer_tests;

/// The systems that transfer batched points, billboards, texts, polylines and
/// polygons to `RenderableFeature`s.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct FeatureTransferSet;

/// How many features the per-frame feature systems visited, for tests that
/// bound their cost by the tiles in view.
#[cfg(test)]
#[derive(bevy_ecs::prelude::Resource, Debug, Default)]
pub(crate) struct FeatureVisits {
    pub(crate) polygon_transfer: usize,
    pub(crate) polygon_height: usize,
    pub(crate) polyline_transfer: usize,
    pub(crate) polyline_height: usize,
}

/// The system that applies `UpdatePolygon` to polygon features.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct UpdatePolygonSet;

pub struct FeaturePlugin;

impl Plugin for FeaturePlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<PolygonResource>()
            .init_resource::<BatchTable>()
            .init_resource::<FeatureBatchIdMap>()
            // Feed attribute-table bytes into the memory ledger before its
            // pressure/stat systems run.
            .add_systems(
                PostUpdate,
                sync_batch_table_bytes.in_set(MemoryAccountingSet),
            )
            // Despawn RenderableFeature after removed event is sent.
            // Otherwise removed event can't reach to client.
            .add_systems(PreUpdate, event::despawn)
            .add_systems(
                Update,
                (
                    point::system::transfer_batched_mesh.in_set(FeatureTransferSet),
                    point::system::update_height_by_terrain_for_batched.after(TileSet),
                    point::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(
                Update,
                (
                    billboard::system::transfer_batched_mesh.in_set(FeatureTransferSet),
                    billboard::system::update_height_by_terrain_for_batched.after(TileSet),
                    billboard::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(
                Update,
                (
                    scatter::system::transfer_batched_mesh.in_set(FeatureTransferSet),
                    scatter::system::update_height_by_terrain_for_batched.after(TileSet),
                    scatter::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(
                Update,
                (
                    text::system::transfer_batched_mesh.in_set(FeatureTransferSet),
                    text::system::update_height_by_terrain_for_batched.after(TileSet),
                    text::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(
                Update,
                (
                    model::system::transfer_mesh,
                    model::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(
                Update,
                (
                    polyline::system::transfer_batched_mesh.in_set(FeatureTransferSet),
                    polyline::system::update_height_by_terrain.after(TileSet),
                    polyline::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(
                Update,
                (
                    polygon::system::transfer_batched_mesh.in_set(FeatureTransferSet),
                    polygon::system::update_polygon.in_set(UpdatePolygonSet),
                    polygon::system::update_height_by_terrain.after(TileSet),
                    polygon::system::remove_batched_feature,
                )
                    .chain(),
            )
            .add_systems(PostUpdate, event::commit);
    }
}
