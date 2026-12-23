use std::any::Any;
use std::sync::Arc;

use bevy_ecs::{entity::Entity, system::Commands};
use navara_buffer_store::BufferStore;
use navara_component::{OrderByDistance, Priority};
use navara_core::{TileXYZ, TilingScheme};
use navara_data_requester::{DataManager, DataRequester, DataRequesterStatus};
use navara_feature_component::batch::BatchTable;
use navara_material::Appearance;
use navara_tile_component::{TileHandle, VectorTile};
use navara_vector_tile::{
    ReadyState, SupplementRequest, TileCacheManager, VectorTileSource,
    data_requester::VectorTileDataRequesterQuery, max_feature_height,
};

use crate::data_requester::{request_mvt_data, request_shared_mvt_data};
use crate::geometry::MatchedLayerInfo;
#[cfg(not(feature = "delegated_worker"))]
use crate::geometry::construct_geometry_multi_layer;

/// Owned version of layer info for storage in MvtSource.
pub struct OwnedMatchedLayerInfo {
    pub layer_id: String,
    /// `Arc`-shared so every in-flight parse task snapshots the appearances by
    /// reference instead of cloning them per tile; an appearance update
    /// copies them on write (`Arc::make_mut`) and hands the parses in flight
    /// the updated `Arc`.
    pub appearances: Arc<Vec<Appearance>>,
    pub limit_layers: Option<Vec<String>>,
}

impl OwnedMatchedLayerInfo {
    pub fn as_ref(&self) -> MatchedLayerInfo<'_> {
        MatchedLayerInfo {
            layer_id: &self.layer_id,
            appearances: self.appearances.as_slice(),
            limit_layers: &self.limit_layers,
        }
    }
}

/// The layers of `layers` in `only`, or all of them.
pub(crate) fn matched_layers<'a>(
    layers: &'a [OwnedMatchedLayerInfo],
    only: Option<&[String]>,
) -> Vec<&'a OwnedMatchedLayerInfo> {
    layers
        .iter()
        .filter(|l| only.is_none_or(|only| only.contains(&l.layer_id)))
        .collect()
}

/// MVT tile source implementing the VectorTileSource trait.
pub struct MvtSource {
    pub url: String,
    pub layers: Vec<OwnedMatchedLayerInfo>,
    /// The source's deepest zoom: a tile past it (a scatter-only layer's detail
    /// tile, see `TraversalConfig::with_scatter_detail`) fetches and parses its
    /// ancestor at this zoom. The detail tiles of one ancestor share its fetch
    /// and buffer through `DataManager`.
    pub max_zoom: usize,
}

impl MvtSource {
    /// The URL of the data `coords` draws from: its ancestor at `max_zoom`
    /// when it is deeper.
    fn tile_url(&self, coords: TileXYZ) -> String {
        TilingScheme::WebMercator { tms: false }.tile_url(&self.url, self.data_coords(coords))
    }

    /// The tile whose data `coords` draws from.
    fn data_coords(&self, coords: TileXYZ) -> TileXYZ {
        let up = coords.z.saturating_sub(self.max_zoom);
        TileXYZ {
            x: coords.x >> up,
            y: coords.y >> up,
            z: coords.z - up,
        }
    }

    fn request(
        &self,
        commands: &mut Commands,
        tile: &VectorTile,
        handle: TileHandle,
        buf: &mut BufferStore,
        data_manager: &mut DataManager,
        priority: Priority,
    ) -> Entity {
        let url = self.tile_url(tile.coords);
        if self.data_coords(tile.coords) == tile.coords {
            request_mvt_data(commands, tile, buf, url, handle, priority)
        } else {
            request_shared_mvt_data(commands, tile, buf, data_manager, url, handle, priority)
        }
    }
}

impl VectorTileSource for MvtSource {
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }

    fn prepare_tile(
        &mut self,
        commands: &mut Commands,
        tile: &mut VectorTile,
        handle: TileHandle,
        tc: &mut TileCacheManager,
        buf: &mut BufferStore,
        data_manager: &mut DataManager,
        data_requesters: &VectorTileDataRequesterQuery,
        priority: Priority,
    ) -> bool {
        if matches!(tile.data_requester_entity_id, Some(e) if data_requesters.contains(e)) {
            return false;
        }
        let e = self.request(commands, tile, handle, buf, data_manager, priority);
        tile.data_requester_entity_id = Some(e);
        tc.requested_tile_caches.insert(handle, e);
        true
    }

    fn request_supplement(
        &mut self,
        commands: &mut Commands,
        tile: &VectorTile,
        handle: TileHandle,
        buf: &mut BufferStore,
        data_manager: &mut DataManager,
        priority: Priority,
    ) -> SupplementRequest {
        SupplementRequest::Requested(self.request(
            commands,
            tile,
            handle,
            buf,
            data_manager,
            priority,
        ))
    }

    fn construct_geometry(
        &mut self,
        commands: &mut Commands,
        batch_table: &mut BatchTable,
        buf: &mut BufferStore,
        tile: &VectorTile,
        _tile_handle: TileHandle,
        rendered_tile: Entity,
        order: &OrderByDistance,
        data_requester: Option<&DataRequester>,
        only_layers: Option<&[String]>,
    ) -> Option<Vec<Entity>> {
        let data_req = data_requester?;
        let layers = matched_layers(&self.layers, only_layers);
        let data_coords = self.data_coords(tile.coords);
        let drawn = (data_coords != tile.coords).then_some(tile.coords);
        // A detail tile's pbf is shared with the other detail tiles of its
        // ancestor: the parse reads it without taking it.
        let shared_pbf = data_req.managed_by_data_manager;

        #[cfg(feature = "delegated_worker")]
        {
            // Offload parsing to the shared parse-mvt worker task. Plain MVT is
            // uncompressed (compression code 0). The pbf bytes stay in the
            // BufferStore until finalize frees them; features are linked to the
            // tile on completion (see `geometry::finalize_parsed_mvt`).
            let _ = &batch_table;
            crate::geometry::spawn_parse_mvt_task(
                commands,
                buf,
                rendered_tile,
                _tile_handle,
                data_coords,
                drawn,
                tile.extent,
                order,
                &layers,
                data_req.handle,
                shared_pbf,
                0,
            )
        }

        #[cfg(not(feature = "delegated_worker"))]
        {
            let _ = rendered_tile;
            let mvt_bin = if shared_pbf {
                buf.get_u8(&data_req.handle)?.to_vec()
            } else {
                buf.remove_u8(&data_req.handle)?
            };

            let matched_layers: Vec<MatchedLayerInfo> = layers.iter().map(|l| l.as_ref()).collect();

            construct_geometry_multi_layer(
                commands,
                batch_table,
                buf,
                mvt_bin,
                data_coords,
                drawn,
                &matched_layers,
                Some((_tile_handle, tile.extent)),
                order,
            )
        }
    }

    fn ready_state(
        &self,
        tile: &VectorTile,
        data_requesters: &VectorTileDataRequesterQuery,
    ) -> ReadyState {
        let data_requester = tile
            .data_requester_entity_id
            .and_then(|e| data_requesters.get(e).ok());
        match data_requester {
            Some((_, dr)) if tile.is_ready(&dr.status) => ReadyState::Success,
            Some((_, dr)) if matches!(dr.status, DataRequesterStatus::Fail) => ReadyState::Failed,
            _ => ReadyState::Pending,
        }
    }

    fn max_feature_height(&self) -> f64 {
        max_feature_height(self.layers.iter().flat_map(|l| l.appearances.iter()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tile_past_max_zoom_fetches_its_ancestor() {
        let source = MvtSource {
            url: "https://t.example/{z}/{x}/{y}.pbf".to_string(),
            layers: vec![],
            max_zoom: 14,
        };
        let at_max = TileXYZ {
            x: 8296,
            y: 5636,
            z: 14,
        };
        assert_eq!(
            source.tile_url(at_max),
            "https://t.example/14/8296/5636.pbf"
        );
        let detail = TileXYZ {
            x: 8296 * 8 + 5,
            y: 5636 * 8 + 2,
            z: 17,
        };
        assert_eq!(
            source.tile_url(detail),
            "https://t.example/14/8296/5636.pbf"
        );
    }
}
