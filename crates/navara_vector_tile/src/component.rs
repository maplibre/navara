use bevy_ecs::component::Component;

#[derive(Component)]
pub struct VectorTileFeatureMarker;

/// Inserted on a vector-tile source entity when layers join it while it may
/// hold tiles built without them (e.g. a layer added to a live, cached
/// source). `supplement_source_tiles` takes it, and gives those tiles the
/// features of `layer_ids`.
#[derive(Component)]
pub struct AddedSourceLayers {
    pub layer_ids: Vec<String>,
}
