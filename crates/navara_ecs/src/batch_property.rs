use bevy_ecs::entity::Entity;
use navara_buffer_store::BufferStore;
use navara_feature_component::{
    batch::{BatchProperty, BatchTable, GlobalBatchIds},
    render::RenderableFeature,
};
use navara_parser::b3dm::BatchTable as B3dmBatchTable;
use navara_property::{PropertyValue, json_value_to_filtered_properties, json_value_to_property};

use crate::App;

pub enum BatchProperties<V> {
    All(Option<V>),
    Filtered(Option<Vec<Option<V>>>),
}

pub struct PickedProperties<V> {
    pub properties: Option<V>,
    pub layer_id: Option<String>,
    pub batch_id: Option<u32>,
    /// The feature set's `RenderableFeature` entity; `None` for a feature
    /// outside a feature set.
    pub feature_set: Option<Entity>,
    /// The feature's top-level id (GeoJSON `id` or MVT feature id), as a JSON
    /// string or number; `None` when the source feature has none.
    pub feature_id: Option<serde_json::Value>,
}

// Derived `Default` would require `V: Default`.
impl<V> Default for PickedProperties<V> {
    fn default() -> Self {
        Self {
            properties: None,
            layer_id: None,
            batch_id: None,
            feature_set: None,
            feature_id: None,
        }
    }
}

impl App {
    /// Generate a new unique global batch id for picking.
    /// The returned id is in the range 1..0xffffff (24-bit RGB color range).
    pub fn gen_global_batch_id(&mut self) -> Option<u32> {
        let mut batch_table = self.app.world_mut().get_resource_mut::<BatchTable>()?;
        batch_table.gen_global_batch_id()
    }

    /// Hands a 3D Tiles 1.1 model exposing several feature ID sets the IDs
    /// its vertices carry, `ids[i * set_count + set]` with sets in the order
    /// of `gltfFeatureIdLabels`, in vertex order (a vertex repeating the
    /// previous one's IDs may be left out). Only the frontend has them: it decodes
    /// the glTF (Draco and meshopt included). Returns whether the sets cross
    /// instead of nesting.
    pub fn report_feature_ids(&mut self, renderable_feature_bits: u64, ids: &[u32]) -> bool {
        let world = self.app.world_mut();
        let Some(RenderableFeature::Model {
            feature_batch_id, ..
        }) = world.get::<RenderableFeature>(Entity::from_bits(renderable_feature_bits))
        else {
            return false;
        };
        let feature_batch_id = *feature_batch_id;
        world
            .get_resource_mut::<BatchTable>()
            .is_some_and(|mut batch_table| batch_table.set_feature_ids(feature_batch_id, ids))
    }

    /// Get properties by a specified global batch id. Also returns the
    /// feature's canonical global batch id (its first instance's id): a
    /// picked instance of a multi-instance feature carries its own id, while
    /// the evaluator reports the canonical one, so callers correlating picks
    /// with styling need the canonical id back.
    pub fn read_property_by_global_batch_id<V: PropertyValue>(
        &mut self,
        batch_id: &u32,
    ) -> PickedProperties<V> {
        // For batched features like MVT(polygon, polyline) and Cesium 3D Tiles.
        if let Some((entity, in_batch_id, canonical_batch_id)) =
            self.search_feature_entity_by_global_batch_id(batch_id)
        {
            // A feature without properties still has its feature set.
            let (properties, layer_id, feature_id) = self
                .read_batch_table_by_global_batch_id(entity, &in_batch_id)
                .unwrap_or((None, None, None));
            return PickedProperties {
                properties,
                layer_id,
                batch_id: Some(canonical_batch_id),
                feature_set: Some(entity),
                feature_id,
            };
        };

        // For other features like GeoJSON and MVT point
        let Some(batch_table) = self.app.world().get_resource::<BatchTable>() else {
            return PickedProperties::default();
        };
        let Some(batch_value) = batch_table.get(batch_id) else {
            return PickedProperties::default();
        };

        let properties = match &batch_value.properties {
            // This should include only one batch.
            Some(BatchProperty::Values(values)) => json_value_to_property(&values[0]),
            _ => None,
        };

        PickedProperties {
            properties,
            layer_id: batch_value.layer_id.clone(),
            batch_id: Some(*batch_id),
            feature_set: None,
            // Same single row as the properties above.
            feature_id: batch_table.feature_id(batch_id, 0).cloned(),
        }
    }

    fn read_batch_table_by_global_batch_id<V: PropertyValue>(
        &mut self,
        entity: Entity,
        in_batch_id: &usize,
    ) -> Option<(Option<V>, Option<String>, Option<serde_json::Value>)> {
        let world = self.app.world_mut();
        let mut query = world.query::<&RenderableFeature>();

        let batch_table = world.get_resource::<BatchTable>()?;

        let renderable_feature = query.get(world, entity).ok()?;

        let feature_batch_id = match renderable_feature {
            RenderableFeature::Model {
                feature_batch_id, ..
            }
            | RenderableFeature::Polyline {
                feature_batch_id, ..
            }
            | RenderableFeature::Polygon {
                feature_batch_id, ..
            }
            | RenderableFeature::Point {
                feature_batch_id, ..
            }
            | RenderableFeature::Billboard {
                feature_batch_id, ..
            }
            | RenderableFeature::Text {
                feature_batch_id, ..
            }
            | RenderableFeature::Scatter {
                feature_batch_id, ..
            } => *feature_batch_id,
            RenderableFeature::Unknown => return None,
        };

        let buf_store = world.get_resource::<BufferStore>()?;
        let batch_value = batch_table.get(&feature_batch_id)?;

        let properties = batch_value
            .properties
            .as_ref()
            .and_then(|batch_prop| match batch_prop {
                BatchProperty::Cesium3dTileset(in_batch_table) => {
                    let batch_table_json = in_batch_table.json().ok()?;
                    in_batch_table.get_property(&batch_table_json, *in_batch_id)
                }
                BatchProperty::Values(values) => json_value_to_property(values.get(*in_batch_id)?),
                BatchProperty::Mvt(mvt_layer_data) => mvt_layer_data.get_properties(*in_batch_id),
                BatchProperty::Cesium3dTilesetV11(gltf_table) => {
                    gltf_table.get_properties(*in_batch_id, buf_store)
                }
            });

        // Ids live beside the properties: in the batch table for GeoJSON rows,
        // in the layer data for MVT.
        let feature_id = match batch_value.properties.as_ref() {
            Some(BatchProperty::Values(_)) => batch_table
                .feature_id(&feature_batch_id, *in_batch_id)
                .cloned(),
            Some(BatchProperty::Mvt(mvt)) => mvt.feature_id(*in_batch_id).map(Into::into),
            _ => None,
        };

        Some((properties, batch_value.layer_id.clone(), feature_id))
    }

    /// Read properties from a batched feature.
    /// The batched feature contains a lot of feature, so [`callback`] will be invoked to each feature's property.
    ///
    /// The last callback argument is the row's top-level id (GeoJSON `id` or
    /// MVT feature id), kept apart from the properties so it never collides
    /// with a property name; `None` when the feature has none (and for 3D Tiles).
    pub fn read_all_batched_properties<
        V: PropertyValue,
        E,
        F: Fn(usize, u32, BatchProperties<V>, Option<&serde_json::Value>) -> Result<(), E>,
    >(
        &mut self,
        renderable_feature_bits: u64,
        keys: Option<&[String]>,
        callback: &F,
    ) -> Result<Option<()>, E> {
        let renderable_feature_entity = Entity::from_bits(renderable_feature_bits);

        self.read_batch_table::<V, E, F>(renderable_feature_entity, keys, callback)
    }

    fn read_batch_table<
        V: PropertyValue,
        E,
        F: Fn(usize, u32, BatchProperties<V>, Option<&serde_json::Value>) -> Result<(), E>,
    >(
        &mut self,
        renderable_feature_entity: Entity,
        keys: Option<&[String]>,
        callback: &F,
    ) -> Result<Option<()>, E> {
        let world = self.app.world_mut();
        let mut query = world.query::<&RenderableFeature>();

        let Some(batch_table) = world.get_resource::<BatchTable>() else {
            return Ok(None);
        };

        let Ok(renderable_feature) = query.get(world, renderable_feature_entity) else {
            return Ok(None);
        };

        let (feature_batch_id, global_batch_ids_entity, model_batch_length) =
            match renderable_feature {
                RenderableFeature::Model {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                }
                | RenderableFeature::Point {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                }
                | RenderableFeature::Billboard {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                }
                | RenderableFeature::Text {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                }
                | RenderableFeature::Scatter {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                }
                | RenderableFeature::Polygon {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                }
                | RenderableFeature::Polyline {
                    feature_batch_id,
                    batch_length,
                    feature_id,
                    ..
                } => (*feature_batch_id, *feature_id, Some(*batch_length as usize)),
                RenderableFeature::Unknown => return Ok(Some(())),
            };

        let Some(batch_value) = batch_table.get(&feature_batch_id) else {
            return Ok(None);
        };

        let global_batch_ids_opt = world
            .get_entity(global_batch_ids_entity)
            .ok()
            .and_then(|e| e.get::<GlobalBatchIds>());

        // One representative global batch id per feature (per property row).
        // Multi-instance features (e.g. MultiPoint) store per-instance ids, so
        // map each feature to its first instance's id via the instance ->
        // feature index buffer; without that buffer, positions already are
        // feature ordinals.
        let global_batch_ids: Option<FeatureGlobalBatchIds> =
            global_batch_ids_opt.and_then(|ids| {
                let store = world.get_resource::<BufferStore>()?;
                let instance_ids = store.get_u32(&ids.handle)?;
                match ids
                    .instance_feature_indices
                    .and_then(|handle| store.get_u32(&handle))
                {
                    Some(feature_indices) => {
                        let mut per_feature: Vec<Option<u32>> = Vec::new();
                        for (&feature, &id) in feature_indices.iter().zip(instance_ids.iter()) {
                            let feature = feature as usize;
                            if feature >= per_feature.len() {
                                per_feature.resize(feature + 1, None);
                            }
                            per_feature[feature].get_or_insert(id);
                        }
                        Some(FeatureGlobalBatchIds::FirstInstance(per_feature))
                    }
                    None => Some(FeatureGlobalBatchIds::Direct(instance_ids)),
                }
            });
        let global_batch_id = |batch_idx: usize, fallback: u32| {
            global_batch_ids
                .as_ref()
                .and_then(|ids| ids.get(batch_idx))
                .unwrap_or(fallback)
        };

        let Some(batch_prop) = batch_value.properties.as_ref() else {
            // A model without a property table (e.g. EXT_mesh_features
            // alone) still has `batch_length` features to style.
            let is_model = matches!(renderable_feature, RenderableFeature::Model { .. });
            let Some(batch_length) = model_batch_length.filter(|_| is_model) else {
                return Ok(None);
            };
            for batch_idx in 0..batch_length {
                let props = match keys {
                    None => BatchProperties::All(None),
                    Some(_) => BatchProperties::Filtered(None),
                };
                callback(
                    batch_idx,
                    global_batch_id(batch_idx, batch_idx as u32),
                    props,
                    None,
                )?;
            }
            return Ok(Some(()));
        };

        match batch_prop {
            BatchProperty::Cesium3dTileset(in_batch_table) => {
                let Some(batch_length) = model_batch_length else {
                    return Ok(Some(()));
                };

                match keys {
                    None => {
                        let Some(batch_table_json) = in_batch_table.json().ok() else {
                            return Ok(None);
                        };
                        for batch_idx in 0..batch_length {
                            let props = in_batch_table.get_property(&batch_table_json, batch_idx);
                            callback(
                                batch_idx,
                                global_batch_id(batch_idx, batch_idx as u32),
                                BatchProperties::All(props),
                                None,
                            )?;
                        }
                    }
                    Some(keys) => {
                        let Some(batch_table_json) = in_batch_table.json_filtered(keys).ok() else {
                            return Ok(None);
                        };
                        let columns = B3dmBatchTable::filtered_columns(&batch_table_json, keys);
                        for batch_idx in 0..batch_length {
                            let props = in_batch_table.get_filtered_properties(&columns, batch_idx);
                            callback(
                                batch_idx,
                                global_batch_id(batch_idx, batch_idx as u32),
                                BatchProperties::Filtered(Some(props)),
                                None,
                            )?;
                        }
                    }
                }
            }
            BatchProperty::Cesium3dTilesetV11(gltf_table) => {
                let Some(batch_length) = model_batch_length else {
                    return Ok(Some(()));
                };

                let binary = world
                    .get_resource::<BufferStore>()
                    .and_then(|bs| gltf_table.resolve_binary(bs));

                match keys {
                    None => {
                        for batch_idx in 0..batch_length {
                            let props: Option<V> =
                                binary.and_then(|b| gltf_table.properties(batch_idx, b));
                            callback(
                                batch_idx,
                                global_batch_id(batch_idx, batch_idx as u32),
                                BatchProperties::All(props),
                                None,
                            )?;
                        }
                    }
                    Some(keys) => {
                        let columns = binary.map(|b| gltf_table.filtered_columns(keys, b));
                        for batch_idx in 0..batch_length {
                            let props = columns.as_ref().and_then(|columns| {
                                gltf_table.filtered_properties::<V>(batch_idx, columns)
                            });
                            callback(
                                batch_idx,
                                global_batch_id(batch_idx, batch_idx as u32),
                                BatchProperties::Filtered(props),
                                None,
                            )?;
                        }
                    }
                }
            }
            BatchProperty::Values(values) => {
                for (batch_idx, value) in values.iter().enumerate() {
                    let global_batch_id = global_batch_id(batch_idx, feature_batch_id);
                    let id = batch_table.feature_id(&feature_batch_id, batch_idx);
                    match keys {
                        None => {
                            let props: Option<V> = json_value_to_property(value);
                            callback(batch_idx, global_batch_id, BatchProperties::All(props), id)?;
                        }
                        Some(keys) => {
                            let props = json_value_to_filtered_properties::<V>(value, keys);
                            callback(
                                batch_idx,
                                global_batch_id,
                                BatchProperties::Filtered(props),
                                id,
                            )?;
                        }
                    }
                }
            }
            BatchProperty::Mvt(mvt_layer_data) => {
                let key_filter = keys.map(|keys| mvt_layer_data.key_filter(keys));
                for batch_idx in 0..mvt_layer_data.feature_count() {
                    let global_batch_id = global_batch_id(batch_idx, feature_batch_id);
                    let id = mvt_layer_data
                        .feature_id(batch_idx)
                        .map(serde_json::Value::from);
                    match &key_filter {
                        None => {
                            let props: Option<V> = mvt_layer_data.get_properties(batch_idx);
                            callback(
                                batch_idx,
                                global_batch_id,
                                BatchProperties::All(props),
                                id.as_ref(),
                            )?;
                        }
                        Some(key_filter) => {
                            let props =
                                mvt_layer_data.get_filtered_properties::<V>(batch_idx, key_filter);
                            callback(
                                batch_idx,
                                global_batch_id,
                                BatchProperties::Filtered(props),
                                id.as_ref(),
                            )?;
                        }
                    }
                }
            }
        }

        Ok(Some(()))
    }
}

/// Global batch ids indexed by feature (property row).
enum FeatureGlobalBatchIds<'a> {
    /// One instance per feature.
    Direct(&'a [u32]),
    /// Each feature's first instance id.
    FirstInstance(Vec<Option<u32>>),
}

impl FeatureGlobalBatchIds<'_> {
    fn get(&self, feature: usize) -> Option<u32> {
        match self {
            Self::Direct(ids) => ids.get(feature).copied(),
            Self::FirstInstance(ids) => ids.get(feature).copied().flatten(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use navara_feature_component::batch::BatchTableValue;

    use super::*;

    #[test]
    fn model_without_property_table_yields_each_feature() {
        let mut app = App::new();
        app.update(0.);
        let world = app.app.world_mut();
        let feature_batch_id = world
            .resource_mut::<BatchTable>()
            .add(Some(BatchTableValue {
                properties: None,
                layer_id: None,
            }))
            .unwrap();
        let feature_id = world.spawn_empty().id();
        let renderable = world
            .spawn(RenderableFeature::Model {
                coordinates: navara_math::Vec3::ZERO,
                crs: navara_core::CRS::Geocentric,
                active: true,
                material: navara_material::ModelMaterial::default(),
                transform: navara_math::Transform::default(),
                feature_id,
                render_info: Default::default(),
                bin: None,
                metadata: None,
                feature_id_sets: None,
                geometry: Default::default(),
                aabb: navara_core::Aabb::default(),
                feature_batch_id,
                batch_length: 3,
            })
            .id();

        for keys in [None, Some(&["a".to_owned()][..])] {
            let seen = RefCell::new(Vec::new());
            let read = app.read_all_batched_properties::<serde_json::Value, (), _>(
                renderable.to_bits(),
                keys,
                &|batch_idx, batch_id, props, _| {
                    let empty = matches!(
                        props,
                        BatchProperties::All(None) | BatchProperties::Filtered(None)
                    );
                    seen.borrow_mut().push((batch_idx, batch_id, empty));
                    Ok(())
                },
            );
            assert_eq!(read, Ok(Some(())));
            assert_eq!(
                seen.into_inner(),
                [(0, 0, true), (1, 1, true), (2, 2, true)]
            );
        }
    }
}
