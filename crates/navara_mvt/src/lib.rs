#![doc = include_str!("../README.md")]

use bevy_app::{App, Plugin, Update};
use bevy_ecs::schedule::IntoScheduleConfigs;
use navara_vector_tile::VectorTileSet;

mod data_requester;
mod geometry;
mod layer;
mod pmtiles_decoder;
pub mod source;
mod source_cache;

pub use geometry::{MatchedLayerInfo, construct_geometry_multi_layer};
pub use navara_vector_tile::LayerResources as MvtLayerResources;
pub use pmtiles_decoder::MvtPmtilesDecoder;
pub use source_cache::{
    MvtSourceCache, MvtSourceId, MvtSourceResources, SourceId, TraversalConfig,
};

pub struct MvtPlugin;

impl Plugin for MvtPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            (
                layer::system::update_mvt_layer,
                layer::system::delete_mvt_layer,
            )
                .chain()
                .in_set(VectorTileSet::Prepare),
        )
        .add_systems(
            Update,
            layer::system::prepare_layer_resource.in_set(VectorTileSet::Prepare),
        );

        #[cfg(feature = "delegated_worker")]
        app.add_systems(
            Update,
            (
                // Finalized features take the layers and appearances of the
                // parse, which a layer update or deletion in the same frame
                // must reach first (the deletion runs after the update).
                geometry::finalize_parsed_mvt.after(layer::system::delete_mvt_layer),
                geometry::cancel_evicted_parse_tasks,
            ),
        );
    }
}

#[cfg(all(test, feature = "delegated_worker"))]
mod test {
    use bevy_app::{App, Update};
    use bevy_ecs::{
        schedule::{ApplyDeferred, Schedules},
        system::{IntoSystem, System},
    };
    use core::any::TypeId;

    use super::*;

    /// `finalize_parsed_mvt` takes the layers and appearances an update or a
    /// deletion writes in the same frame: it runs after `update_mvt_layer` and
    /// `delete_mvt_layer`, with a sync point between.
    #[test]
    fn finalize_runs_after_the_layer_update_and_deletion() {
        let mut app = App::new();
        app.add_plugins(MvtPlugin);
        let world = app.world_mut();
        let mut schedule = world.resource_mut::<Schedules>().remove(Update).unwrap();
        schedule.initialize(world).unwrap();
        let find = |system: TypeId| {
            schedule
                .systems()
                .unwrap()
                .enumerate()
                .find(|(_, (_, s))| s.system_type() == system)
                .map(|(i, (key, _))| (i, key))
                .unwrap()
        };
        let (finalize, finalize_key) =
            find(IntoSystem::into_system(geometry::finalize_parsed_mvt).system_type());
        for writer in [
            IntoSystem::into_system(layer::system::update_mvt_layer).system_type(),
            IntoSystem::into_system(layer::system::delete_mvt_layer).system_type(),
        ] {
            let (writer, writer_key) = find(writer);
            // Unordered, the two would conflict on `MvtParseFinalizeContext`.
            assert!(
                !schedule
                    .graph()
                    .conflicting_systems()
                    .iter()
                    .any(|(a, b, _)| {
                        [*a, *b] == [writer_key, finalize_key]
                            || [*b, *a] == [writer_key, finalize_key]
                    })
            );
            assert!(writer < finalize);
            assert!(
                schedule
                    .systems()
                    .unwrap()
                    .skip(writer)
                    .take(finalize - writer)
                    .any(|(_, s)| s.system_type() == TypeId::of::<ApplyDeferred>())
            );
        }
    }
}
