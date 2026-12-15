use bevy_ecs::{
    component::Component,
    entity::Entity,
    prelude::Resource,
    query::{With, Without},
    system::{Commands, Query, SystemParam},
};

use navara_buffer_store::{BufferStore, Handle};
use navara_component::Deleted;
use navara_layer::LayerId;
use navara_material::{
    Appearance, BillboardMaterial, PointMaterial, PolygonMaterial, PolylineMaterial, TextMaterial,
};

pub use navara_parser::cesium3dtiles::property_table::{
    ColumnSlice, PropertyColumnData, PropertyTableData,
};
use navara_parser::{b3dm::BatchTable as B3dmBatchTable, mvt::MvtLayerData};
use navara_property::PropertyValue;
use rustc_hash::FxHashMap;

use crate::batched_geometry::BatchedPointGeometry;
use crate::id::FeatureId;
use crate::unique_id::{UniqueFeatureId, UniqueGlobalBatchId, UniqueId};

#[derive(Component, Debug, Default)]
pub struct BatchedFeature {
    pub construct_polygon_feature: Option<Entity>,
    pub construct_polyline_feature: Option<Entity>,
    /// Whether the feature should be active (visible) immediately when transferred.
    /// GeoJSON sets this to `true`; MVT tiles use `false` (activated by tile visibility).
    pub default_active: bool,
}

impl BatchedFeature {
    /// Marks worker task entities as `Deleted` for cleanup.
    pub fn despawn_recursively(&self, commands: &mut Commands) {
        if let Some(e) = self.construct_polyline_feature {
            let _ = commands.get_entity(e).as_mut().map(|e| e.insert(Deleted));
        }
        if let Some(e) = self.construct_polygon_feature {
            let _ = commands.get_entity(e).as_mut().map(|e| e.insert(Deleted));
        }
    }
}

/// The materials of the batched features not transferred to a
/// `RenderableFeature` yet, which the transfer takes when it runs: a polyline
/// or polygon waits for its tessellation in a worker task, and a point,
/// billboard or text built in the frame of a layer update is transferred on
/// the next frame. A layer update has to reach these too, since the
/// `LayerStore` lists only transferred features.
#[allow(clippy::type_complexity)]
#[derive(SystemParam)]
pub struct UntransferredFeatureMaterials<'w, 's> {
    points: Query<
        'w,
        's,
        (
            &'static LayerId,
            &'static FeatureId,
            &'static mut PointMaterial,
            &'static mut BatchedPointGeometry,
        ),
        With<BatchedFeature>,
    >,
    billboards: Query<
        'w,
        's,
        (
            &'static LayerId,
            &'static FeatureId,
            &'static mut BillboardMaterial,
            &'static mut BatchedPointGeometry,
        ),
        (With<BatchedFeature>, Without<PointMaterial>),
    >,
    texts: Query<
        'w,
        's,
        (
            &'static LayerId,
            &'static FeatureId,
            &'static mut TextMaterial,
        ),
        With<BatchedFeature>,
    >,
    polylines: Query<
        'w,
        's,
        (
            &'static LayerId,
            &'static FeatureId,
            &'static mut PolylineMaterial,
        ),
        With<BatchedFeature>,
    >,
    polygons: Query<
        'w,
        's,
        (
            &'static LayerId,
            &'static FeatureId,
            &'static mut PolygonMaterial,
        ),
        With<BatchedFeature>,
    >,
}

impl UntransferredFeatureMaterials<'_, '_> {
    /// Applies the updated `appearance` of the layer `layer_id`.
    pub fn update(&mut self, layer_id: &str, appearance: &Appearance) {
        let untransferred =
            |id: &LayerId, feature: &FeatureId| feature.0.is_none() && id.0 == layer_id;
        match appearance {
            Appearance::Point(_) | Appearance::Heatmap(_) => {
                for (id, feature, mut material, mut geometry) in &mut self.points {
                    if untransferred(id, feature) {
                        material.update_from_appearance(appearance, &mut geometry.transform);
                    }
                }
            }
            Appearance::Billboard(from) => {
                for (id, feature, mut material, mut geometry) in &mut self.billboards {
                    if untransferred(id, feature) {
                        material.update(from, &mut geometry.transform);
                    }
                }
            }
            Appearance::Text(from) => {
                for (id, feature, mut material) in &mut self.texts {
                    if untransferred(id, feature) {
                        material.update(from);
                    }
                }
            }
            Appearance::Polyline(from) => {
                for (id, feature, mut material) in &mut self.polylines {
                    if untransferred(id, feature) {
                        material.update(from);
                    }
                }
            }
            Appearance::Polygon(from) => {
                for (id, feature, mut material) in &mut self.polygons {
                    if untransferred(id, feature) {
                        material.update(from);
                    }
                }
            }
            _ => {}
        }
    }
}

#[derive(Component, Debug)]
pub struct BatchId(pub f32);

/// This is used to retrieve batch's properties by index.
#[derive(Component, Debug, Clone)]
pub struct BatchIndex(pub u32);

// b3dm feature's batch id
#[derive(Component, Debug, Default)]
pub struct FeatureBatchId(pub u32);

// The global batch ID and the selection state corresponding to the internal batch ID in b3dm.
#[derive(Component, Default, Clone, Debug)]
pub struct GlobalBatchIds {
    pub handle: Handle,
    pub batch_length: u32,
    /// Maps each per-instance entry in `handle` to its feature ordinal (the row
    /// index into the batch properties). `None` means instances and features are
    /// 1:1, so the position in `handle` is already the feature ordinal.
    pub instance_feature_indices: Option<Handle>,
}

impl GlobalBatchIds {
    /// Free the id buffers and return every contained picking id to the
    /// generator. Idempotent across clones sharing the same handles, so both
    /// the `FeatureBatchIdMap` entry and the feature's own component can be
    /// destroyed through this without double effects.
    pub fn destroy(&self, buf: &mut BufferStore, batch_table: &mut BatchTable) {
        if let Some(global_ids) = buf.remove_u32(&self.handle) {
            for id in global_ids {
                batch_table.release_global_batch_id(id);
            }
        }
        if let Some(feature_indices) = self.instance_feature_indices {
            buf.remove(&feature_indices);
        }
    }
}

// Search b3dm feature by global batch id
#[derive(Resource, Default, Debug)]
pub struct FeatureBatchIdMap {
    pub map: FxHashMap<Entity, GlobalBatchIds>,
}

impl FeatureBatchIdMap {
    pub fn new() -> Self {
        Self {
            map: FxHashMap::default(),
        }
    }

    pub fn add(&mut self, key: Entity, ids: GlobalBatchIds) {
        self.map.insert(key, ids);
    }
    pub fn get(&self, key: &Entity) -> Option<&GlobalBatchIds> {
        self.map.get(key)
    }
    pub fn remove(
        &mut self,
        key: &Entity,
        buf: &mut BufferStore,
        batch_table: &mut BatchTable,
    ) -> bool {
        if let Some(ids) = self.get(key) {
            ids.destroy(buf, batch_table);
            self.map.remove(key);
            return true;
        }
        false
    }
}

pub enum BatchProperty {
    Values(Vec<serde_json::Value>),
    Cesium3dTileset(B3dmBatchTable),
    /// Lazy MVT properties - parsed on demand
    Mvt(MvtLayerData),
    /// 3D Tiles 1.1 property table from EXT_structural_metadata.
    /// Properties are decoded lazily from binary buffers on demand.
    /// Binary data is resolved from BufferStore at read time via the handle.
    Cesium3dTilesetV11(GltfPropertyTable),
}

/// An exposed feature ID set of a 3D Tiles 1.1 tile and the property table
/// its IDs index.
pub struct GltfFeatureIdSet {
    pub label: String,
    /// `None` when the set names no property table.
    pub table: Option<PropertyTableData>,
    /// The ID marking vertices that belong to no feature of the set.
    pub null_feature_id: Option<u64>,
}

/// [`GltfPropertyTable::rows`] where no vertex gave the set an ID.
pub const NO_ROW: u32 = u32::MAX;

/// The property tables of a 3D Tiles 1.1 tile, decoded lazily from the GLB
/// in BufferStore.
pub struct GltfPropertyTable {
    /// The exposed sets; the batch ordinals are the IDs of the first.
    pub sets: Vec<GltfFeatureIdSet>,
    /// Properties nest under each set's label (the source names
    /// `featureIdLabels`) instead of being the first set's, flat.
    pub labeled: bool,
    /// Number of batch ordinals.
    pub feature_count: usize,
    /// Handle to the GLB binary in BufferStore.
    pub handle: Handle,
    /// Byte offset where the BIN chunk **data** starts within the full GLB binary
    /// (i.e. after the 8-byte chunk header: chunk_length + chunk_type).
    pub bin_data_start: usize,
    /// The ID each other set carries on the vertices of an ordinal, at
    /// `rows[ordinal * (sets.len() - 1) + set - 1]`. Built by
    /// [`BatchTable::set_feature_ids`] from the IDs the frontend decoded.
    pub rows: Vec<u32>,
}

/// Columns of [`GltfPropertyTable::filtered_columns`]: per set, one entry per
/// key (none for a set without a table), and the positions of the keys that
/// name the set itself.
pub struct GltfColumns<'a> {
    sets: Vec<Vec<Option<ColumnSlice<'a>>>>,
    whole_rows: Vec<Vec<usize>>,
    key_count: usize,
    binary: &'a [u8],
}

impl GltfPropertyTable {
    /// Resolve the BIN chunk slice from BufferStore.
    pub fn resolve_binary<'a>(&self, buf_store: &'a BufferStore) -> Option<&'a [u8]> {
        let glb = buf_store.get_u8(&self.handle)?;
        glb.get(self.bin_data_start..)
    }

    /// The row of `set`'s table for `ordinal`, `None` when no vertex gave it
    /// one or it is the set's null feature ID.
    fn row(&self, set: usize, ordinal: usize) -> Option<usize> {
        let row = match set {
            0 => ordinal,
            _ => {
                let others = self.sets.len() - 1;
                let index = ordinal.checked_mul(others)?.checked_add(set - 1)?;
                match *self.rows.get(index)? {
                    NO_ROW => return None,
                    row => row as usize,
                }
            }
        };
        (self.sets[set].null_feature_id != Some(row as u64)).then_some(row)
    }

    /// The tables with the row each gives `ordinal`.
    fn tables_at(
        &self,
        ordinal: usize,
    ) -> impl Iterator<Item = (usize, &GltfFeatureIdSet, &PropertyTableData, usize)> {
        self.sets
            .iter()
            .enumerate()
            .filter_map(move |(index, set)| {
                Some((index, set, set.table.as_ref()?, self.row(index, ordinal)?))
            })
    }

    /// Get all properties for a feature at the given index.
    pub fn get_properties<V: PropertyValue>(
        &self,
        index: usize,
        buf_store: &BufferStore,
    ) -> Option<V> {
        self.properties(index, self.resolve_binary(buf_store)?)
    }

    /// All properties of the feature at `ordinal`. `binary` is the BIN chunk.
    pub fn properties<V: PropertyValue>(&self, ordinal: usize, binary: &[u8]) -> Option<V> {
        if !self.labeled {
            let (_, _, table, row) = self.tables_at(ordinal).next()?;
            return table.get_properties(row, binary);
        }
        let mut props = V::empty_map();
        for (_, set, table, row) in self.tables_at(ordinal) {
            if let Some(value) = table.get_properties(row, binary) {
                V::insert(&mut props, set.label.clone(), value);
            }
        }
        Some(V::finalize_map(props))
    }

    /// Resolve `keys` to columns once, for reading many features with
    /// [`Self::filtered_properties`]. With labels, a key names
    /// `<label>.<property>` (neither may contain `.`), or `<label>` for the
    /// set's whole row.
    pub fn filtered_columns<'a>(&'a self, keys: &[String], binary: &'a [u8]) -> GltfColumns<'a> {
        let columns = self.sets.iter().map(|set| {
            let Some(table) = &set.table else {
                return Vec::new();
            };
            if !self.labeled {
                return table.filtered_columns(keys, binary);
            }
            let set_keys: Vec<String> = keys
                .iter()
                .map(|key| {
                    key.strip_prefix(set.label.as_str())
                        .and_then(|rest| rest.strip_prefix('.'))
                        .unwrap_or_default()
                        .to_owned()
                })
                .collect();
            table.filtered_columns(&set_keys, binary)
        });
        let whole_rows = self
            .sets
            .iter()
            .map(|set| {
                let names_set = |(_, key): &(usize, &String)| self.labeled && **key == set.label;
                keys.iter()
                    .enumerate()
                    .filter(names_set)
                    .map(|(position, _)| position)
                    .collect()
            })
            .collect();
        GltfColumns {
            sets: columns.collect(),
            whole_rows,
            key_count: keys.len(),
            binary,
        }
    }

    /// The properties `columns` names of the feature at `ordinal`, in the
    /// order of their keys.
    pub fn filtered_properties<V: PropertyValue>(
        &self,
        ordinal: usize,
        columns: &GltfColumns,
    ) -> Option<Vec<Option<V>>> {
        if !self.labeled {
            let (index, _, table, row) = self.tables_at(ordinal).next()?;
            return table.get_filtered_properties(row, &columns.sets[index]);
        }
        let mut values: Vec<Option<V>> = (0..columns.key_count).map(|_| None).collect();
        for (index, _, table, row) in self.tables_at(ordinal) {
            let Some(set_values) = table.get_filtered_properties::<V>(row, &columns.sets[index])
            else {
                continue;
            };
            for (value, set_value) in values.iter_mut().zip(set_values) {
                if set_value.is_some() {
                    *value = set_value;
                }
            }
            for &position in &columns.whole_rows[index] {
                values[position] = table.get_properties(row, columns.binary);
            }
        }
        Some(values)
    }
}

/// [`GltfPropertyTable::rows`], as long as the largest ordinal reached needs,
/// from the IDs of the vertices in order, laid
/// out as `ids[i * set_count + set]` (a repeat of the previous vertex's IDs
/// changes nothing, so it may be left out), [`NO_ROW`] for a set the vertex's
/// primitive lacks: per ordinal (an ID of set 0 below `feature_count`), the
/// ID each other set carries on its first vertex with one. An ID equal to its
/// set's entry of `nulls` (`nullFeatureId`) is no ID. The flag tells whether
/// a later vertex carried another, which happens when the sets do not nest.
pub fn feature_id_rows(
    ids: &[u32],
    set_count: usize,
    feature_count: usize,
    nulls: &[Option<u64>],
) -> (Vec<u32>, bool) {
    let others = set_count - 1;
    // Grown to the ordinals the vertices reach: `feature_count` comes from
    // the glTF and may be far larger than its data.
    let mut rows = Vec::new();
    let mut crossing = false;
    for vertex in ids.chunks_exact(set_count) {
        let ordinal = vertex[0] as usize;
        if ordinal >= feature_count || nulls[0] == Some(ordinal as u64) {
            continue;
        }
        let Some(end) = (ordinal + 1).checked_mul(others) else {
            continue;
        };
        if rows.len() < end {
            rows.resize(end, NO_ROW);
        }
        let ordinal_rows = &mut rows[end - others..end];
        for ((row, &id), null) in ordinal_rows.iter_mut().zip(&vertex[1..]).zip(&nulls[1..]) {
            if id == NO_ROW || *null == Some(id.into()) {
                continue;
            }
            if *row == NO_ROW {
                *row = id;
            } else {
                crossing |= *row != id;
            }
        }
    }
    rows.shrink_to_fit();
    (rows, crossing)
}

pub struct BatchTableValue {
    pub properties: Option<BatchProperty>,
    pub layer_id: Option<String>,
}

impl BatchTableValue {
    pub fn empty() -> Self {
        Self {
            properties: None,
            layer_id: None,
        }
    }
}

/// Per-entry accounting record, so `remove` can reverse exactly what `add`
/// contributed (owned bytes + which shared `Arc`s it referenced).
#[derive(Default)]
struct EntryAccounting {
    /// Bytes owned exclusively by this entry.
    owned_bytes: usize,
    /// Pointers into `arc_registry` for shared tables this entry references.
    arc_ptrs: [Option<usize>; 2],
}

/// Refcounted shared allocation (an MVT keys/values table) so multiple batch
/// entries sharing one tile's `Arc` count its bytes only once.
struct ArcEntry {
    bytes: usize,
    refs: u32,
}

/// Rough byte size of a `serde_json::Value` tree (GeoJSON property path).
fn json_bytes(value: &serde_json::Value) -> usize {
    use serde_json::Value;
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => size_of::<Value>(),
        Value::String(s) => size_of::<Value>() + s.capacity(),
        Value::Array(a) => size_of::<Value>() + a.iter().map(json_bytes).sum::<usize>(),
        Value::Object(o) => {
            size_of::<Value>()
                + o.iter()
                    .map(|(k, v)| k.capacity() + json_bytes(v))
                    .sum::<usize>()
        }
    }
}

#[derive(Resource)]
pub struct BatchTable {
    map: FxHashMap<u32, Option<BatchTableValue>>,
    /// Parallel accounting keyed by the same batch id. Kept separate from
    /// `BatchTableValue` so the (externally constructed) value struct stays
    /// unchanged.
    accounting: FxHashMap<u32, EntryAccounting>,
    /// Shared `Arc` allocations by pointer identity, refcounted within this
    /// table so a layer's shared keys/values table is counted once.
    arc_registry: FxHashMap<usize, ArcEntry>,
    /// Top-level GeoJSON feature ids (`string | number`) per batch, indexed like
    /// the batch's `Values` rows. Kept apart from the properties so a property
    /// can never collide with the id. Only batches that have ids appear here,
    /// and a row without an id is `None`.
    feature_ids: FxHashMap<u32, Vec<Option<serde_json::Value>>>,
    /// Sum of all owned + shared bytes currently held. Surfaced to the memory
    /// ledger as external (non-BufferStore) CPU bytes.
    total_bytes: usize,
    unique_feature_batch_id: UniqueFeatureId,
    unique_global_batch_id: UniqueGlobalBatchId,
}

impl Default for BatchTable {
    fn default() -> Self {
        Self::new()
    }
}

impl BatchTable {
    pub fn new() -> Self {
        Self {
            map: FxHashMap::default(),
            accounting: FxHashMap::default(),
            arc_registry: FxHashMap::default(),
            feature_ids: FxHashMap::default(),
            total_bytes: 0,
            unique_feature_batch_id: UniqueFeatureId::new(),
            unique_global_batch_id: UniqueGlobalBatchId::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Bytes held by this table's property data — invisible to `BufferStore`
    /// (plain `Vec`s/`HashMap`s), so the memory ledger reads it from here.
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// Register a shared allocation: adds its bytes to the total only on first
    /// reference. Returns the ptr so the caller records it for `remove`.
    fn register_arc(&mut self, ptr: usize, bytes: usize) -> usize {
        self.arc_registry
            .entry(ptr)
            .and_modify(|e| e.refs += 1)
            .or_insert_with(|| {
                self.total_bytes += bytes;
                ArcEntry { bytes, refs: 1 }
            });
        ptr
    }

    /// Drop one reference to a shared allocation, freeing its bytes when the
    /// last reference within this table goes away.
    fn unregister_arc(&mut self, ptr: usize) {
        if let Some(entry) = self.arc_registry.get_mut(&ptr) {
            entry.refs -= 1;
            if entry.refs == 0 {
                self.total_bytes -= entry.bytes;
                self.arc_registry.remove(&ptr);
            }
        }
    }

    /// Compute the accounting for a freshly inserted value and fold it into
    /// the running totals.
    fn account_insert(&mut self, value: Option<&BatchTableValue>) -> EntryAccounting {
        let mut acc = EntryAccounting::default();
        let Some(BatchTableValue {
            properties: Some(props),
            ..
        }) = value
        else {
            return acc;
        };
        match props {
            BatchProperty::Mvt(d) => {
                acc.owned_bytes = d.owned_bytes();
                self.total_bytes += acc.owned_bytes;
                acc.arc_ptrs[0] = Some(self.register_arc(d.keys_ptr(), d.keys_shared_bytes()));
                acc.arc_ptrs[1] = Some(self.register_arc(d.values_ptr(), d.values_shared_bytes()));
            }
            BatchProperty::Values(vals) => {
                acc.owned_bytes = vals.iter().map(json_bytes).sum();
                self.total_bytes += acc.owned_bytes;
            }
            // b3dm batch tables own their JSON + binary property blobs as plain
            // `Vec`s (invisible to BufferStore); attribute-rich tiles make these
            // large, so count them.
            BatchProperty::Cesium3dTileset(bt) => {
                acc.owned_bytes = bt.json_data.capacity() + bt.binary_data.capacity();
                self.total_bytes += acc.owned_bytes;
            }
            // glTF 1.1 (EXT_structural_metadata) resolves its bulk binary from
            // BufferStore via the handle (already counted); only small column
            // metadata lives here, so it is not tracked. Its rows arrive later
            // through `set_feature_ids`, which counts them.
            BatchProperty::Cesium3dTilesetV11(_) => {}
        }
        acc
    }

    /// Store the feature property to `map`.
    pub fn add(&mut self, value: Option<BatchTableValue>) -> Option<u32> {
        let key = self.unique_feature_batch_id.get()?;
        let acc = self.account_insert(value.as_ref());
        self.accounting.insert(key, acc);
        self.map.insert(key, value);
        Some(key)
    }

    pub fn init_values(&mut self, layer_id: Option<String>) -> Option<u32> {
        self.add(Some(BatchTableValue {
            properties: Some(BatchProperty::Values(vec![])),
            layer_id,
        }))
    }

    /// Initialize with lazy MVT property storage.
    /// Properties are not parsed until accessed.
    pub fn init_mvt(&mut self, layer_id: Option<String>, mvt_data: MvtLayerData) -> Option<u32> {
        self.add(Some(BatchTableValue {
            properties: Some(BatchProperty::Mvt(mvt_data)),
            layer_id,
        }))
    }

    pub fn gen_global_batch_id(&mut self) -> Option<u32> {
        let key = self.unique_global_batch_id.get()?;

        Some(key)
    }

    /// Return a destroyed feature's global batch id to the generator. The
    /// 24-bit picking id space is shared by the whole session, so ids must be
    /// recycled when their geometry is destroyed or long sessions exhaust it.
    /// Idempotent, so destroy paths that see the same id twice (e.g. via the
    /// `FeatureBatchIdMap` and the geometry's own attribute) are safe.
    pub fn release_global_batch_id(&mut self, id: u32) -> bool {
        self.unique_global_batch_id.release(id)
    }

    pub fn add_values(&mut self, key: u32, props: serde_json::Value) {
        let Some(Some(table_value)) = self.map.get_mut(&key) else {
            return;
        };

        let Some(BatchProperty::Values(values)) = &mut table_value.properties else {
            return;
        };

        // The Values vec is append-only and never mutated in place, so the
        // owned-bytes delta is exactly this one value's bytes — compute it once
        // instead of re-summing the whole vec (which made a k-element layer O(k²)
        // over its k pushes).
        let delta = json_bytes(&props);
        values.push(props);

        if let Some(acc) = self.accounting.get_mut(&key) {
            acc.owned_bytes += delta;
            self.total_bytes += delta;
        }
    }

    /// Like [`Self::add_values`], also recording the feature's top-level id
    /// (when it has one) for the row being appended.
    pub fn add_values_with_id(
        &mut self,
        key: u32,
        props: serde_json::Value,
        id: Option<serde_json::Value>,
    ) {
        let Some(Some(BatchTableValue {
            properties: Some(BatchProperty::Values(values)),
            ..
        })) = self.map.get(&key)
        else {
            return;
        };
        let row = values.len();
        self.add_values(key, props);

        let Some(id) = id else {
            return;
        };
        // The id's heap payload (its inline `Value` sits in the vector slot),
        // plus any growth of the vector itself, padding `None` rows included,
        // so the ledger counts slots as the MVT path does.
        let heap = json_bytes(&id) - size_of::<serde_json::Value>();
        let ids = self.feature_ids.entry(key).or_default();
        let capacity = ids.capacity();
        ids.resize(row + 1, None);
        ids[row] = Some(id);
        let delta = heap + (ids.capacity() - capacity) * size_of::<Option<serde_json::Value>>();
        if let Some(acc) = self.accounting.get_mut(&key) {
            acc.owned_bytes += delta;
            self.total_bytes += delta;
        }
    }

    /// Builds the [`GltfPropertyTable::rows`] of batch `key` from the IDs of
    /// each vertex (see [`feature_id_rows`]). Returns whether the sets cross
    /// instead of nesting.
    pub fn set_feature_ids(&mut self, key: u32, ids: &[u32]) -> bool {
        let Some(Some(BatchTableValue {
            properties: Some(BatchProperty::Cesium3dTilesetV11(table)),
            ..
        })) = self.map.get_mut(&key)
        else {
            return false;
        };
        let set_count = table.sets.len();
        let nulls: Vec<Option<u64>> = table.sets.iter().map(|set| set.null_feature_id).collect();
        debug_assert!(set_count > 1 && ids.len().is_multiple_of(set_count));
        let (rows, crossing) = feature_id_rows(ids, set_count, table.feature_count, &nulls);
        let old_bytes = table.rows.capacity() * size_of::<u32>();
        table.rows = rows;
        let new_bytes = table.rows.capacity() * size_of::<u32>();
        if let Some(acc) = self.accounting.get_mut(&key) {
            acc.owned_bytes = acc.owned_bytes + new_bytes - old_bytes;
            self.total_bytes = self.total_bytes + new_bytes - old_bytes;
        }
        crossing
    }

    /// The feature id of `row` in batch `key`, if the source feature had one.
    pub fn feature_id(&self, key: &u32, row: usize) -> Option<&serde_json::Value> {
        self.feature_ids.get(key)?.get(row)?.as_ref()
    }

    pub fn get(&self, key: &u32) -> Option<&BatchTableValue> {
        self.map.get(key).and_then(|value| value.as_ref())
    }

    pub fn remove(&mut self, key: &u32) {
        if let Some(acc) = self.accounting.remove(key) {
            self.total_bytes -= acc.owned_bytes;
            for ptr in acc.arc_ptrs.into_iter().flatten() {
                self.unregister_arc(ptr);
            }
        }
        self.feature_ids.remove(key);
        self.map.remove(key);
        self.unique_feature_batch_id.release(*key);
    }
}

#[cfg(test)]
mod feature_id_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ids_are_stored_per_row_apart_from_properties() {
        let mut t = BatchTable::new();
        let key = t.init_values(None).unwrap();
        t.add_values_with_id(key, json!({"$id": "b"}), Some(json!(1)));
        t.add_values_with_id(key, json!({"$id": "b"}), None);
        t.add_values_with_id(key, json!({}), Some(json!("x")));

        assert_eq!(t.feature_id(&key, 0), Some(&json!(1)));
        assert_eq!(t.feature_id(&key, 1), None);
        assert_eq!(t.feature_id(&key, 2), Some(&json!("x")));
        assert_eq!(t.feature_id(&key, 3), None);
    }

    #[test]
    fn remove_balances_bytes_including_ids() {
        let mut t = BatchTable::new();
        let key = t.init_values(None).unwrap();
        t.add_values_with_id(key, json!({"a": 1}), Some(json!("id")));
        assert!(t.total_bytes() > 0);
        t.remove(&key);
        assert_eq!(t.total_bytes(), 0);
        assert_eq!(t.feature_id(&key, 0), None);
    }

    #[test]
    fn counts_the_id_vector_padding() {
        let mut t = BatchTable::new();
        let key = t.init_values(None).unwrap();
        for _ in 0..1000 {
            t.add_values_with_id(key, json!(null), None);
        }
        let before = t.total_bytes();
        // One id at row 1000 pads 1000 `None` slots in front of it.
        t.add_values_with_id(key, json!(null), Some(json!(1)));
        let added = t.total_bytes() - before;
        assert!(
            added >= 1001 * size_of::<Option<serde_json::Value>>(),
            "added {added} bytes"
        );
        t.remove(&key);
        assert_eq!(t.total_bytes(), 0);
    }
}

#[cfg(test)]
mod accounting_tests {
    use super::*;
    use navara_parser::mvt::MvtLayerData;
    use std::sync::Arc;

    fn mvt(keys: Arc<Vec<geozero::mvt::tile::Value>>) -> MvtLayerData {
        // Reuse a shared values Arc across entries to exercise dedup.
        MvtLayerData::from_raw(
            Arc::new(vec!["name".to_string(), "height".to_string()]),
            keys,
            vec![0, 0, 1, 1],
            &[4],
        )
    }

    fn shared_values() -> Arc<Vec<geozero::mvt::tile::Value>> {
        Arc::new(vec![
            geozero::mvt::tile::Value {
                string_value: Some("a_long_building_name".to_string()),
                ..Default::default()
            },
            geozero::mvt::tile::Value {
                double_value: Some(1.0),
                ..Default::default()
            },
        ])
    }

    #[test]
    fn insert_and_remove_balances_to_zero() {
        let mut t = BatchTable::new();
        let id = t.init_mvt(None, mvt(shared_values())).unwrap();
        assert!(t.total_bytes() > 0);
        t.remove(&id);
        assert_eq!(t.total_bytes(), 0);
        assert!(t.arc_registry.is_empty());
    }

    #[test]
    fn shared_values_arc_counted_once() {
        let mut t = BatchTable::new();
        let values = shared_values();
        // Two batch entries share the same values Arc (same tile/layer).
        let a = t.init_mvt(None, mvt(values.clone())).unwrap();
        let after_first = t.total_bytes();
        let b = t.init_mvt(None, mvt(values.clone())).unwrap();

        // The second entry adds only its own owned bytes + keys arc, NOT a
        // second copy of the shared values table.
        let values_bytes = mvt(values.clone()).values_shared_bytes();
        let delta = t.total_bytes() - after_first;
        assert!(
            delta < values_bytes,
            "second entry re-counted the shared values table: delta={delta} values={values_bytes}"
        );

        // The values arc survives until BOTH sharers are removed.
        let values_ptr = mvt(values.clone()).values_ptr();
        t.remove(&a);
        assert!(t.arc_registry.contains_key(&values_ptr));
        t.remove(&b);
        assert!(!t.arc_registry.contains_key(&values_ptr));
        assert_eq!(t.total_bytes(), 0);
    }

    #[test]
    fn values_path_grows_and_frees() {
        let mut t = BatchTable::new();
        let id = t.init_values(None).unwrap();
        let empty = t.total_bytes();
        t.add_values(id, serde_json::json!({ "name": "some feature name" }));
        assert!(t.total_bytes() > empty);
        t.remove(&id);
        assert_eq!(t.total_bytes(), 0);
    }

    #[test]
    fn b3dm_batch_table_json_and_binary_counted() {
        let mut t = BatchTable::new();
        let bt = B3dmBatchTable {
            json_data: vec![0u8; 4096],
            binary_data: vec![0u8; 8192],
        };
        let id = t
            .add(Some(BatchTableValue {
                properties: Some(BatchProperty::Cesium3dTileset(bt)),
                layer_id: None,
            }))
            .unwrap();
        assert!(t.total_bytes() >= 4096 + 8192);
        t.remove(&id);
        assert_eq!(t.total_bytes(), 0);
    }
}

#[cfg(test)]
mod global_batch_id_tests {
    use super::*;

    /// Destroying a feature's ids must return them to the generator — the
    /// 24-bit picking space is session-global, so unreleased ids would leak
    /// until the tab dies — and free both id buffers.
    #[test]
    fn destroy_releases_picking_ids_and_buffers() {
        let mut t = BatchTable::new();
        let mut buf = BufferStore::default();
        let a = t.gen_global_batch_id().unwrap();
        let b = t.gen_global_batch_id().unwrap();
        // MultiPoint-style: two instances of feature `a`, one of `b`.
        let ids = GlobalBatchIds {
            handle: buf.new_u32(vec![a, a, b]),
            batch_length: 3,
            instance_feature_indices: Some(buf.new_u32(vec![0, 0, 1])),
        };
        ids.destroy(&mut buf, &mut t);

        // Already released, so a second release reports the id as absent.
        assert!(!t.release_global_batch_id(a));
        assert!(!t.release_global_batch_id(b));
        assert!(buf.get_u32(&ids.handle).is_none());
        assert!(
            buf.get_u32(&ids.instance_feature_indices.unwrap())
                .is_none()
        );

        // A shared clone destroyed through another path stays a no-op.
        ids.destroy(&mut buf, &mut t);
    }
}

#[cfg(test)]
mod gltf_property_table_tests {
    use super::*;
    use proptest::prelude::*;
    use std::collections::HashMap;
    use std::sync::Arc;

    const BIN_DATA_START: usize = 4;

    fn scalar_column(
        values_range: std::ops::Range<usize>,
        component_type: &str,
    ) -> PropertyColumnData {
        PropertyColumnData {
            values_range,
            component_type: component_type.to_owned(),
            element_type: "SCALAR".to_owned(),
            no_data: None,
            string_no_data: None,
            default: None,
            string_offsets_range: None,
            string_offset_type: "UINT32".to_owned(),
            normalized: false,
            offset: None,
            scale: None,
            omitted: false,
        }
    }

    fn table(count: u32, name: &str, column: PropertyColumnData) -> PropertyTableData {
        PropertyTableData {
            count,
            properties: Arc::new(HashMap::from([(name.to_owned(), column)])),
        }
    }

    /// A fine "part" set (3 rows of UINT32 `kind`, the ordinals) over a coarse
    /// "building" set (2 rows of FLOAT32 `height`): parts 0 and 1 sit in
    /// building 0, part 2 in building 1.
    fn two_sets(buf: &mut BufferStore, building_null: Option<u64>) -> GltfPropertyTable {
        let mut bin = vec![0u8; BIN_DATA_START];
        for kind in [7u32, 8, 9] {
            bin.extend_from_slice(&kind.to_le_bytes());
        }
        for height in [10.5f32, 20.0] {
            bin.extend_from_slice(&height.to_le_bytes());
        }
        let mut table = GltfPropertyTable {
            sets: vec![
                GltfFeatureIdSet {
                    label: "part".to_owned(),
                    table: Some(table(3, "kind", scalar_column(0..12, "UINT32"))),
                    null_feature_id: None,
                },
                GltfFeatureIdSet {
                    label: "building".to_owned(),
                    table: Some(table(2, "height", scalar_column(12..20, "FLOAT32"))),
                    null_feature_id: building_null,
                },
            ],
            labeled: true,
            feature_count: 3,
            handle: buf.new_u8(bin),
            bin_data_start: BIN_DATA_START,
            rows: Vec::new(),
        };
        // Per vertex: [part, building].
        table.rows = feature_id_rows(&[0, 0, 1, 0, 2, 1, 2, 1], 2, 3, &[None; 2]).0;
        table
    }

    #[test]
    fn labeled_properties_nest_each_sets_row_under_its_label() {
        let mut buf = BufferStore::default();
        let table = two_sets(&mut buf, None);

        let props: serde_json::Value = table.get_properties(1, &buf).unwrap();
        assert_eq!(props["part"]["kind"].as_u64(), Some(8));
        assert_eq!(props["building"]["height"].as_f64(), Some(10.5));

        let props: serde_json::Value = table.get_properties(2, &buf).unwrap();
        assert_eq!(props["part"]["kind"].as_u64(), Some(9));
        assert_eq!(props["building"]["height"].as_f64(), Some(20.0));
    }

    #[test]
    fn labeled_filtered_properties_read_label_dot_property_keys() {
        let mut buf = BufferStore::default();
        let table = two_sets(&mut buf, None);
        let binary = table.resolve_binary(&buf).unwrap();

        let keys = ["building.height", "part.kind", "height", "part.height"].map(String::from);
        let columns = table.filtered_columns(&keys, binary);
        let values: Vec<Option<serde_json::Value>> =
            table.filtered_properties(2, &columns).unwrap();
        assert_eq!(values[0].as_ref().and_then(|v| v.as_f64()), Some(20.0));
        assert_eq!(values[1].as_ref().and_then(|v| v.as_u64()), Some(9));
        assert!(values[2].is_none());
        assert!(values[3].is_none());
    }

    /// With labels the root keys are the labels, so a bare label reads the
    /// set's whole row.
    #[test]
    fn labeled_filtered_properties_read_a_bare_label_as_its_sets_row() {
        let mut buf = BufferStore::default();
        let table = two_sets(&mut buf, None);
        let binary = table.resolve_binary(&buf).unwrap();

        let keys = ["building", "part.kind"].map(String::from);
        let columns = table.filtered_columns(&keys, binary);
        let values: Vec<Option<serde_json::Value>> =
            table.filtered_properties(2, &columns).unwrap();
        assert_eq!(values[0], Some(serde_json::json!({ "height": 20.0 })));
        assert_eq!(values[1].as_ref().and_then(|v| v.as_u64()), Some(9));
    }

    // standard: EXT_mesh_features "Feature ID" (nullFeatureId)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features#feature-id
    #[test]
    fn a_null_feature_id_gives_its_set_no_properties() {
        let mut buf = BufferStore::default();
        let table = two_sets(&mut buf, Some(1));

        let props: serde_json::Value = table.get_properties(2, &buf).unwrap();
        assert!(props.get("building").is_none());
        assert_eq!(props["part"]["kind"].as_u64(), Some(9));
    }

    /// Before the frontend reports the vertex IDs, only the ordinal's own set
    /// has a row.
    #[test]
    fn other_sets_have_no_row_until_the_ids_arrive() {
        let mut buf = BufferStore::default();
        let mut table = two_sets(&mut buf, None);
        table.rows.clear();

        let props: serde_json::Value = table.get_properties(0, &buf).unwrap();
        assert!(props.get("building").is_none());
        assert_eq!(props["part"]["kind"].as_u64(), Some(7));
    }

    /// Without `featureIdLabels` the one set's properties stay flat.
    #[test]
    fn unlabeled_properties_are_the_first_sets_flat() {
        let mut buf = BufferStore::default();
        let mut table = two_sets(&mut buf, None);
        table.sets.truncate(1);
        table.labeled = false;
        table.rows.clear();

        let props: serde_json::Value = table.get_properties(1, &buf).unwrap();
        assert_eq!(props["kind"].as_u64(), Some(8));
        let binary = table.resolve_binary(&buf).unwrap();
        let columns = table.filtered_columns(&["kind".to_owned()], binary);
        let values: Vec<Option<serde_json::Value>> =
            table.filtered_properties(2, &columns).unwrap();
        assert_eq!(values[0].as_ref().and_then(|v| v.as_u64()), Some(9));
    }

    /// The finest set may name no table; filtered reads still give one value
    /// per key.
    #[test]
    fn filtered_properties_give_every_key_when_the_first_set_has_no_table() {
        let mut buf = BufferStore::default();
        let mut table = two_sets(&mut buf, None);
        table.sets[0].table = None;
        let binary = table.resolve_binary(&buf).unwrap();

        let columns = table.filtered_columns(&["building.height".to_owned()], binary);
        let values: Vec<Option<serde_json::Value>> =
            table.filtered_properties(2, &columns).unwrap();
        assert_eq!(values.len(), 1, "one value per key, got {values:?}");
        assert_eq!(values[0].as_ref().and_then(|v| v.as_f64()), Some(20.0));
    }

    // standard: EXT_mesh_features "Feature ID" (nullFeatureId)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features#feature-id
    /// Vertices with the finest set's null ID belong to no feature, so the
    /// parents they carry neither fill a row nor count as crossing.
    #[test]
    fn vertices_with_the_primary_null_id_relate_no_sets() {
        let (rows, crossing) = feature_id_rows(&[0, 5, 0, 6, 1, 6], 2, 2, &[Some(0), None]);
        assert!(!crossing);
        assert_eq!(rows, [NO_ROW, 6]);
    }

    /// Another set's null ID marks a vertex that is in none of its features:
    /// it fills no row and does not count as crossing.
    #[test]
    fn a_secondary_null_id_neither_fills_a_row_nor_crosses() {
        let nulls = [None, Some(255)];
        assert_eq!(
            feature_id_rows(&[0, 255, 0, 7, 0, 7], 2, 1, &nulls),
            (vec![7], false)
        );
        assert_eq!(
            feature_id_rows(&[0, 7, 0, 255], 2, 1, &nulls),
            (vec![7], false)
        );
    }

    /// A vertex of a primitive without a set carries [`NO_ROW`] for it: the
    /// other sets still relate, and it never counts as crossing.
    #[test]
    fn a_missing_set_on_some_vertices_relates_the_others() {
        // [part, building, floor]; the second primitive has no building set.
        let ids = [0, 3, 4, 1, NO_ROW, 7, 0, NO_ROW, 4];
        let (rows, crossing) = feature_id_rows(&ids, 3, 2, &[None; 3]);
        assert!(!crossing);
        assert_eq!(rows, [3, 4, NO_ROW, 7]);
    }

    #[test]
    fn set_feature_ids_counts_the_rows_in_the_ledger() {
        let mut buf = BufferStore::default();
        let mut table = two_sets(&mut buf, None);
        table.rows = Vec::new();
        let mut batch_table = BatchTable::default();
        let key = batch_table
            .add(Some(BatchTableValue {
                properties: Some(BatchProperty::Cesium3dTilesetV11(table)),
                layer_id: None,
            }))
            .unwrap();
        let before = batch_table.total_bytes();

        assert!(!batch_table.set_feature_ids(key, &[0, 0, 1, 0, 2, 1]));
        assert_eq!(batch_table.total_bytes(), before + 3 * size_of::<u32>());
        // A second report replaces the rows instead of adding to them.
        assert!(!batch_table.set_feature_ids(key, &[0, 1, 1, 1, 2, 1]));
        assert_eq!(batch_table.total_bytes(), before + 3 * size_of::<u32>());

        batch_table.remove(&key);
        assert_eq!(batch_table.total_bytes(), before);
    }

    /// With three sets each ordinal holds two rows; every set reads its own.
    #[test]
    fn each_other_set_reads_its_own_row_of_the_ordinal() {
        let mut buf = BufferStore::default();
        let mut table = two_sets(&mut buf, None);
        let floor = GltfFeatureIdSet {
            label: "floor".to_owned(),
            table: Some(table.sets[0].table.take().unwrap()),
            null_feature_id: None,
        };
        table.sets.push(floor);
        // Per vertex: [part, building, floor].
        table.rows = feature_id_rows(&[0, 0, 2, 1, 0, 1, 2, 1, 0], 3, 3, &[None; 3]).0;

        let props: serde_json::Value = table.get_properties(1, &buf).unwrap();
        assert_eq!(props["building"]["height"].as_f64(), Some(10.5));
        assert_eq!(props["floor"]["kind"].as_u64(), Some(8));
        let props: serde_json::Value = table.get_properties(2, &buf).unwrap();
        assert_eq!(props["building"]["height"].as_f64(), Some(20.0));
        assert_eq!(props["floor"]["kind"].as_u64(), Some(7));
    }

    /// The rows grow with the ordinals the vertices reach, not with the
    /// declared feature count, which a few bytes of glTF can make huge.
    #[test]
    fn rows_are_as_long_as_the_ordinals_the_vertices_reach() {
        let (rows, _) = feature_id_rows(&[0, 1, 5, 2], 2, 0xff_ffff, &[None; 2]);
        assert_eq!(rows.len(), 6);
        assert_eq!(rows[5], 2);
        let (rows, _) = feature_id_rows(&[], 3, 0xff_ffff, &[None; 3]);
        assert!(rows.is_empty());
    }

    /// Fine features with, per coarser set, the parent each one sits in, and
    /// the fine ID of each vertex (some features have no vertex).
    fn nested_sets() -> impl Strategy<Value = (usize, Vec<Vec<u32>>, Vec<u32>)> {
        (1usize..40, 1usize..4).prop_flat_map(|(fine, coarse_sets)| {
            (
                Just(fine),
                prop::collection::vec(prop::collection::vec(0u32..50, fine), coarse_sets),
                prop::collection::vec(0..fine as u32 + 3, 0..200),
            )
        })
    }

    fn vertex_ids(parents: &[Vec<u32>], fine_ids: &[u32]) -> Vec<u32> {
        let mut ids = Vec::new();
        for &id in fine_ids {
            ids.push(id);
            // An ID past the feature count carries arbitrary parents.
            ids.extend(
                parents
                    .iter()
                    .map(|p| p.get(id as usize).copied().unwrap_or(id * 7 % 5)),
            );
        }
        ids
    }

    proptest! {
        /// When the sets nest, every ordinal with a vertex gets the parent it
        /// sits in from each coarser set, ordinals without one get none, and
        /// nothing is reported as crossing.
        #[test]
        fn nested_sets_give_each_ordinal_its_parents((fine, parents, fine_ids) in nested_sets()) {
            let ids = vertex_ids(&parents, &fine_ids);
            let (rows, crossing) = feature_id_rows(&ids, parents.len() + 1, fine, &vec![None; parents.len() + 1]);

            prop_assert!(!crossing);
            for ordinal in 0..fine {
                let has_vertex = fine_ids.contains(&(ordinal as u32));
                for (set, parent) in parents.iter().enumerate() {
                    let row = rows.get(ordinal * parents.len() + set).copied().unwrap_or(NO_ROW);
                    prop_assert_eq!(row, if has_vertex { parent[ordinal] } else { NO_ROW });
                }
            }
        }

        /// Leaving out a vertex whose IDs repeat the previous vertex's, as the
        /// frontend does, changes neither the rows nor the crossing flag.
        #[test]
        fn repeated_vertices_change_nothing(
            vertices in prop::collection::vec(prop::collection::vec(0u32..6, 3), 0..80),
        ) {
            let ids: Vec<u32> = vertices.concat();
            let mut kept: Vec<u32> = Vec::new();
            for vertex in &vertices {
                if !kept.ends_with(vertex) {
                    kept.extend(vertex);
                }
            }
            let nulls = [None, Some(5), None];
            prop_assert_eq!(feature_id_rows(&ids, 3, 5, &nulls), feature_id_rows(&kept, 3, 5, &nulls));
        }

        /// A vertex giving an ordinal another parent than an earlier vertex
        /// did is reported, and the earlier parent stays.
        #[test]
        fn crossing_sets_are_reported_and_keep_the_first_parent(
            (fine, parents, fine_ids) in nested_sets(),
            ordinal in 0usize..40,
        ) {
            let ordinal = (ordinal % fine) as u32;
            let mut ids = vertex_ids(&parents, &fine_ids);
            let first = parents[0][ordinal as usize];
            let set_count = parents.len() + 1;
            let mut vertex = vec![ordinal; set_count];
            vertex[1..].copy_from_slice(&parents.iter().map(|p| p[ordinal as usize]).collect::<Vec<_>>());
            ids.extend(&vertex);
            vertex[1] = first + 1;
            ids.extend(&vertex);

            let (rows, crossing) = feature_id_rows(&ids, set_count, fine, &vec![None; set_count]);
            prop_assert!(crossing);
            prop_assert_eq!(rows[ordinal as usize * parents.len()], first);
        }
    }
}
