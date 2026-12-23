//! [`MvtPmtilesDecoder`]: the MVT payload decoder injected into a
//! `navara_pmtiles::PmtilesSource`. It reuses the exact MVT decode path used for
//! `{z}/{x}/{y}` tiles, so a PMTiles archive carrying MVT renders identically to
//! a templated MVT source.

use std::any::Any;

use bevy_ecs::{entity::Entity, system::Commands};
use navara_buffer_store::{BufferStore, Handle};
use navara_component::OrderByDistance;
use navara_feature_component::batch::BatchTable;
use navara_parser::pmtiles::Compression;
use navara_pmtiles::TilePayloadDecoder;
use navara_tile_component::{TileHandle, VectorTile};

#[cfg(not(feature = "delegated_worker"))]
use crate::geometry::{MatchedLayerInfo, construct_geometry_multi_layer};
use crate::source::{OwnedMatchedLayerInfo, matched_layers};

/// Decodes MVT tile payloads pulled from a PMTiles archive into geometry.
pub struct MvtPmtilesDecoder {
    /// Per-layer styling/filtering, identical to what `MvtSource` holds.
    pub layers: Vec<OwnedMatchedLayerInfo>,
}

impl TilePayloadDecoder for MvtPmtilesDecoder {
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }

    #[allow(clippy::too_many_arguments)]
    fn decode(
        &self,
        commands: &mut Commands,
        batch_table: &mut BatchTable,
        buf: &mut BufferStore,
        pbf_handle: Handle,
        compression: Compression,
        tile: &VectorTile,
        tile_handle: TileHandle,
        rendered_tile: Entity,
        order: &OrderByDistance,
        only_layers: Option<&[String]>,
    ) -> Option<Vec<Entity>> {
        let layers = matched_layers(&self.layers, only_layers);
        #[cfg(feature = "delegated_worker")]
        {
            // Offload decompression + parsing to the shared worker task; the raw
            // bytes stay in the BufferStore until finalize frees them.
            let _ = &batch_table;
            crate::geometry::spawn_parse_mvt_task(
                commands,
                buf,
                rendered_tile,
                tile_handle,
                tile.coords,
                None,
                tile.extent,
                order,
                &layers,
                pbf_handle,
                false,
                navara_parser::pmtiles::compression_to_code(compression),
            )
        }

        #[cfg(not(feature = "delegated_worker"))]
        {
            let _ = rendered_tile;
            let raw = buf.remove_u8(&pbf_handle)?;
            let payload = match compression {
                Compression::None => raw,
                _ => navara_parser::pmtiles::decompress(compression, &raw).ok()?,
            };

            let matched_layers: Vec<MatchedLayerInfo> = layers.iter().map(|l| l.as_ref()).collect();

            construct_geometry_multi_layer(
                commands,
                batch_table,
                buf,
                payload,
                tile.coords,
                None,
                &matched_layers,
                Some((tile_handle, tile.extent)),
                order,
            )
        }
    }

    fn max_feature_height(&self) -> f64 {
        navara_vector_tile::max_feature_height(
            self.layers.iter().flat_map(|l| l.appearances.iter()),
        )
    }
}

#[cfg(all(test, feature = "delegated_worker"))]
mod test {
    use std::sync::Arc;

    use bevy_ecs::{
        system::{ResMut, RunSystemOnce},
        world::World,
    };
    use navara_core::TileXYZ;

    use super::*;
    use crate::geometry::MvtParseFinalizeContext;

    /// A layer added to a built tile is parsed without the tile's other
    /// layers, whose features the tile already has.
    #[test]
    fn it_should_parse_only_the_layers_asked_for() {
        let parsed = |world: &mut World, only: Option<Vec<String>>| -> Vec<String> {
            world.init_resource::<BatchTable>();
            world.init_resource::<BufferStore>();
            world
                .run_system_once(
                    move |mut commands: Commands,
                          mut batch_table: ResMut<BatchTable>,
                          mut buf: ResMut<BufferStore>| {
                        let layer = |id: &str| OwnedMatchedLayerInfo {
                            layer_id: id.to_string(),
                            appearances: Arc::default(),
                            limit_layers: None,
                        };
                        let tile = VectorTile::new(TileXYZ { x: 0, y: 0, z: 0 }, 0., 0.);
                        let pbf = buf.new_u8(vec![]);
                        MvtPmtilesDecoder {
                            layers: vec![layer("building"), layer("poi")],
                        }
                        .decode(
                            &mut commands,
                            &mut batch_table,
                            &mut buf,
                            pbf,
                            Compression::None,
                            &tile,
                            0,
                            Entity::PLACEHOLDER,
                            &tile.load_order(),
                            only.as_deref(),
                        );
                    },
                )
                .unwrap();
            let parse = world
                .query::<&MvtParseFinalizeContext>()
                .single(world)
                .unwrap();
            parse.appearances.iter().map(|(id, _)| id.clone()).collect()
        };

        let only = Some(vec!["poi".to_string()]);
        assert_eq!(parsed(&mut World::new(), only), ["poi"]);
        assert_eq!(parsed(&mut World::new(), None), ["building", "poi"]);
    }
}
