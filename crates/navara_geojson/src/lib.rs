#![doc = include_str!("../README.md")]

use bevy_app::{App, Plugin, Update};
use bevy_ecs::schedule::IntoScheduleConfigs;
use navara_layer::{LayerDescStore, LayerStore};
use navara_vector_tile::VectorTileSet;

mod geometry;
mod system;
mod tile;

pub struct GeoJsonPlugin;

impl Plugin for GeoJsonPlugin {
    fn build(&self, app: &mut App) {
        // TODO: Carve out those layer management structs into `navara_layer_event` plugin.
        app.insert_resource(LayerStore::new());
        app.insert_resource(LayerDescStore::new());
        app.add_systems(
            Update,
            (
                system::request_geojson,
                system::parse_geojson,
                system::construct_feature,
                tile::setup_tiled_geojson,
                system::update_geo_json_layer,
                tile::retile_geojson_on_buffer_change,
                system::delete_geo_json_layer,
            )
                .chain()
                .in_set(VectorTileSet::Prepare),
        );
    }
}

#[cfg(test)]
mod test {
    use bevy_app::{App, Update};
    use bevy_ecs::{
        schedule::Schedules,
        system::{IntoSystem, System},
    };
    use core::any::TypeId;

    use super::*;

    /// The plugin takes down a layer's index after the frame's layer updates,
    /// so an update that changes the buffer rebuilds it.
    #[test]
    fn retile_runs_after_the_layer_update() {
        let mut app = App::new();
        app.add_plugins(GeoJsonPlugin);
        let world = app.world_mut();
        let mut schedule = world.resource_mut::<Schedules>().remove(Update).unwrap();
        schedule.initialize(world).unwrap();
        let position = |system: TypeId| {
            schedule
                .systems()
                .unwrap()
                .position(|(_, s)| s.system_type() == system)
                .unwrap()
        };
        let update = position(IntoSystem::into_system(system::update_geo_json_layer).system_type());
        let retile =
            position(IntoSystem::into_system(tile::retile_geojson_on_buffer_change).system_type());
        assert!(update < retile);
    }
}
