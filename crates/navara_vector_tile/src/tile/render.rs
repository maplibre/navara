use std::collections::HashMap;

use bevy_ecs::{
    component::Component,
    entity::Entity,
    lifecycle::HookContext,
    system::{Commands, Query},
    world::DeferredWorld,
};

use navara_component::Deleted;
use navara_feature_component::{batch::BatchedFeature, id::FeatureId};
use navara_layer::LayerId;
use navara_memory::TileCost;
use navara_tile_component::TileHandle;
use rustc_hash::FxHashMap;

/// Removed features grouped by layer ID.
/// Used to properly update LayerStore for each layer when tiles are destroyed.
pub type RemovedFeaturesByLayer = HashMap<String, Vec<Entity>>;

/// Points a batched feature entity back at the [`RenderedTile`] that owns it.
/// Inserted when the tile's geometry finalizes, so JS-side per-feature memory
/// reports (batch data textures, billboard atlases) can land on the owning
/// tile's cost. Dies with the feature entity; its removal drops the feature's
/// term from the tile, because the JS `0` report of the disposed mesh arrives
/// after the feature is despawned and can no longer resolve the tile.
#[derive(Component, Clone, Copy)]
#[component(on_remove = on_owning_vector_tile_remove)]
pub struct OwningVectorTile(pub Entity);

fn on_owning_vector_tile_remove(mut world: DeferredWorld, ctx: HookContext) {
    let Some(tile) = world.get::<OwningVectorTile>(ctx.entity).map(|o| o.0) else {
        return;
    };
    let Some(mut gpu_cost) = world.get_mut::<VectorTileGpuCost>(tile) else {
        return;
    };
    if gpu_cost.js_measured.remove(&ctx.entity).is_none() {
        return;
    }
    let gpu_est = gpu_cost.total();
    let cpu = world.get::<TileCost>(tile).map(|t| t.cpu).unwrap_or(0);
    // Re-inserting TileCost keeps the ledger in step through its hooks; the
    // tile may be despawned in the same flush.
    world
        .commands()
        .entity(tile)
        .try_insert(TileCost { cpu, gpu_est });
}

/// GPU cost terms of a rendered vector tile, mirroring `TerrainTileGpuCost`:
/// `geometry` is the buffer-byte measurement taken at finalize
/// (`estimate_vector_tile_cost`), `js_measured` the footprint per feature of
/// what its JS mesh allocates and grows lazily (its batch data texture, a
/// billboard's image atlas, and a tile's scatter instance matrices), which only
/// a JS report (`reportFeatureGpuBytes`) can size. The owning `TileCost.gpu_est`
/// is kept equal to [`VectorTileGpuCost::total`].
#[derive(Component, Default, Debug)]
pub struct VectorTileGpuCost {
    pub geometry: u64,
    js_measured: FxHashMap<Entity, u64>,
}

impl VectorTileGpuCost {
    pub fn new(geometry: u64) -> Self {
        Self {
            geometry,
            js_measured: FxHashMap::default(),
        }
    }

    /// Replaces (not accumulates) the JS-measured footprint reported for one
    /// feature; `0` clears the entry (the JS mesh was disposed).
    pub fn set_js_measured(&mut self, feature: Entity, bytes: u64) {
        if bytes == 0 {
            self.js_measured.remove(&feature);
        } else {
            self.js_measured.insert(feature, bytes);
        }
    }

    /// Takes over the terms of features that move to this tile.
    pub fn absorb(&mut self, other: Self) {
        self.geometry = self.geometry.saturating_add(other.geometry);
        self.js_measured.extend(other.js_measured);
    }

    pub fn total(&self) -> u64 {
        self.js_measured
            .values()
            .fold(self.geometry, |acc, b| acc.saturating_add(*b))
    }
}

#[derive(Component, Default)]
pub struct RenderedTile {
    pub tile_handle: TileHandle,
    pub feature_ids: Option<Vec<Entity>>,
}

impl RenderedTile {
    /// Destroys all features in this tile.
    /// Returns features grouped by layer ID so each layer's store can be updated.
    /// Used when the entire tile is being removed.
    #[allow(clippy::too_many_arguments)]
    pub fn destroy(
        &mut self,
        commands: &mut Commands,
        features: &Query<(&FeatureId, &LayerId)>,
        batched_features: &Query<&BatchedFeature>,
    ) -> RemovedFeaturesByLayer {
        let mut removed_by_layer: RemovedFeaturesByLayer = HashMap::new();
        if let Some(feature_ids) = self.feature_ids.take() {
            for feature_id in feature_ids {
                if let Ok(batched_feature) = batched_features.get(feature_id) {
                    batched_feature.despawn_recursively(commands);
                }

                // Track RenderableFeature for LayerStore removal, but DON'T mark as Deleted here.
                // The remove_batched_feature system will mark it as Deleted after calling
                // feature.destroy() to clean up BufferStore handles.
                if let Ok((fid, layer_id)) = features.get(feature_id)
                    && let Some(fid_entity) = fid.0
                {
                    removed_by_layer
                        .entry(layer_id.0.clone())
                        .or_default()
                        .push(fid_entity);
                }
                commands.entity(feature_id).insert(Deleted);
            }
        }
        removed_by_layer
    }

    /// Removes only features that belong to a specific layer.
    /// Used when a layer is deleted but other layers still share the same source.
    pub fn destroy_features_for_layer(
        &mut self,
        commands: &mut Commands,
        features: &Query<(&FeatureId, &LayerId)>,
        batched_features: &Query<&BatchedFeature>,
        target_layer_id: &LayerId,
    ) -> Vec<Entity> {
        let mut removed_features = Vec::new();

        let Some(feature_ids) = &mut self.feature_ids else {
            return removed_features;
        };

        let mut indices_to_remove = Vec::new();

        for (idx, &entity) in feature_ids.iter().enumerate() {
            if let Ok((feature_id, layer_id)) = features.get(entity)
                && layer_id == target_layer_id
            {
                indices_to_remove.push(idx);

                // Despawn child entities
                if let Ok(batched) = batched_features.get(entity) {
                    batched.despawn_recursively(commands);
                }

                // Track RenderableFeature for LayerStore removal
                if let Some(fid) = feature_id.0 {
                    removed_features.push(fid);
                }
                commands.entity(entity).insert(Deleted);
            }
        }

        // Remove from the list in reverse order to maintain indices
        for idx in indices_to_remove.into_iter().rev() {
            feature_ids.remove(idx);
        }

        removed_features
    }
}
