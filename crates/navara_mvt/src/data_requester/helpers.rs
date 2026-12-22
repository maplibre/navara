use bevy_ecs::{entity::Entity, system::Commands};
use navara_buffer_store::BufferStore;
use navara_component::{Priority, Requested};
use navara_data_requester::{
    DataManager, DataRequester, DataRequesterExtension, DataRequesterStatus,
};
use navara_tile_component::{TileHandle, VectorTile};

use super::MvtDataRequesterMarker;

pub(crate) fn request_mvt_data(
    commands: &mut Commands,
    tile: &VectorTile,
    buf: &mut BufferStore,
    url: String,
    handle: TileHandle,
    priority: Priority,
) -> Entity {
    commands
        .spawn((
            MvtDataRequesterMarker(handle),
            DataRequester::from_store(url, buf, DataRequesterExtension::Mvt),
            tile.load_order(),
            priority,
        ))
        .id()
}

/// Like [`request_mvt_data`], but every request for `url` shares one fetch and
/// one buffer through `data_manager`, which frees the buffer with its last
/// consumer. A parse must read the buffer without taking it (`shared_pbf`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn request_shared_mvt_data(
    commands: &mut Commands,
    tile: &VectorTile,
    buf: &mut BufferStore,
    data_manager: &mut DataManager,
    url: String,
    handle: TileHandle,
    priority: Priority,
) -> Entity {
    let e = commands.spawn_empty().id();
    let (shared, is_new, fetch_enqueued) =
        data_manager.register_consumer(url.clone(), None, e, buf);
    // The bytes may live on the JS side (`External`), so test the entry only.
    let status = if !is_new && buf.get(&shared).is_some() {
        DataRequesterStatus::Success
    } else {
        DataRequesterStatus::Pending
    };
    let waits = fetch_enqueued && status == DataRequesterStatus::Pending;
    let mut entity = commands.entity(e);
    entity.insert((
        MvtDataRequesterMarker(handle),
        DataRequester::new_with_status(shared, url, DataRequesterExtension::Mvt, status),
        tile.load_order(),
        priority,
    ));
    // Another consumer's fetch is in flight: wait for it instead of sending one.
    if waits {
        entity.insert(Requested);
    }

    e
}
