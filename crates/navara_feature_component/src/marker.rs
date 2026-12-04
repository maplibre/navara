use bevy_ecs::{component::Component, entity::Entity, system::Commands};

#[derive(Component)]
pub struct DeletedFeatureMarker;

#[derive(Component)]
pub struct BatchedFeatureMarker;

// This is used for a feature that is needed to switch LOD. For example, MVT's feature is need to be switched by LOD.
#[derive(Component)]
pub struct LODFeatureMarker;

/// A feature of a vector tile in the memory budget's retention pool. The
/// per-frame feature systems and the event scans of `event::commit` skip it,
/// so their cost follows the tiles in view, not the pool.
#[derive(Component)]
pub struct Dormant;

/// A feature that turns [`Dormant`] once `event::commit` has emitted its
/// events for this frame, so the change that pooled its tile, or one made
/// while it was pooled (a layer update), still reaches the frontend.
#[derive(Component)]
pub struct DormantAfterCommit;

/// Has `event::commit` emit the change just made to the [`Dormant`] `feature`:
/// it is scanned in this frame's commit and turns dormant again after it.
pub fn emit_dormant_change(commands: &mut Commands, feature: Entity) {
    commands
        .entity(feature)
        .try_remove::<Dormant>()
        .try_insert(DormantAfterCommit);
}

#[cfg(test)]
mod tests {
    use bevy_ecs::world::World;

    use super::*;

    /// The feature leaves `Dormant` for this frame's commit; one despawned
    /// before the commands apply (its tile destroyed) is skipped.
    #[test]
    fn emit_dormant_change_wakes_the_feature_for_one_commit() {
        let mut world = World::new();
        let feature = world.spawn(Dormant).id();
        let despawned = world.spawn(Dormant).id();
        world.despawn(despawned);

        let mut commands = world.commands();
        emit_dormant_change(&mut commands, feature);
        emit_dormant_change(&mut commands, despawned);
        world.flush();

        let feature = world.entity(feature);
        assert!(!feature.contains::<Dormant>());
        assert!(feature.contains::<DormantAfterCommit>());
    }
}
