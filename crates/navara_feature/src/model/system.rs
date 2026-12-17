use bevy_ecs::{
    entity::Entity,
    query::{Added, With},
    system::{Commands, Query, ResMut},
};
use navara_buffer_store::BufferStore;
use navara_component::Deleted;
use navara_core::{Aabb, WGS84_64};
use navara_feature_component::{
    DeletedFeatureMarker,
    batch::{BatchTable, FeatureBatchId, FeatureBatchIdMap, GlobalBatchIds},
    id::FeatureId,
    render::{ModelRenderInformation, RenderableFeature, TransferableModelGeometry},
};
use navara_layer::{LayerId, LayerStore};
use navara_material::ModelMaterial;
use navara_math::{Quat, Transform, Vec3};

use navara_feature_component::model::{
    ModelBin, ModelGeometry, ModelInactive, ModelMarker, TileContentMetadata, TileFeatureIdSets,
};

use navara_geometry::TransferableFloatAttribute;

#[allow(clippy::type_complexity)]
pub fn transfer_mesh(
    mut commands: Commands,
    mut feature_batch_id_map: ResMut<FeatureBatchIdMap>,
    mut models: Query<
        (
            Entity,
            &LayerId,
            &FeatureBatchId,
            &GlobalBatchIds,
            Option<&mut FeatureId>,
            &ModelGeometry,
            &mut ModelMaterial,
            // For GLB
            Option<&ModelBin>,
            Option<&TileContentMetadata>,
            Option<&TileFeatureIdSets>,
            Option<&Transform>,
            Option<&Aabb>,
            // For glTF
            // Option<&ModelJson>,
            Option<&DeletedFeatureMarker>,
            Option<&ModelInactive>,
        ),
        Added<ModelGeometry>,
    >,
    mut layer_store: ResMut<LayerStore>,
) {
    for (
        entity,
        layer_id,
        feature_batch_id,
        global_batch_ids,
        mut feature_id,
        geometry,
        mut material,
        bin,
        metadata,
        feature_id_sets,
        adjustment_transform,
        aabb,
        deleted_marker,
        inactive,
    ) in &mut models
    {
        if deleted_marker.is_some() {
            continue;
        }

        let position: Vec3 = if material
            .internal
            .as_ref()
            .is_some_and(|internal| internal.point_cloud)
        {
            geometry.coords
        } else {
            geometry
                .crs
                .to_vec3(WGS84_64, geometry.coords, material.height)
        };

        let transform = if material.should_rotate_in_default {
            let lnglat = geometry.crs.to_lng_lat(WGS84_64, geometry.coords);
            let lng = lnglat.lng.val();
            let lat = lnglat.lat.val();
            let rotation_y = Quat::from_rotation_y(-lat);
            let rotation_z = Quat::from_rotation_z(lng);
            let adjust_model = Quat::from_rotation_z(-std::f64::consts::PI / 2.0);
            let rotation = rotation_z * rotation_y * adjust_model;
            Transform::from_translation(position)
                .with_rotation(rotation)
                .with_scale(Vec3::new(
                    material.size as f64,
                    material.size as f64,
                    material.size as f64,
                ))
        } else {
            Transform::from_translation(position).with_scale(Vec3::new(
                material.size as f64,
                material.size as f64,
                material.size as f64,
            ))
        };
        let transform = match adjustment_transform {
            Some(a) => {
                if material
                    .internal
                    .as_ref()
                    .is_some_and(|internal| internal.point_cloud)
                {
                    a.mul_transform(transform)
                } else {
                    transform.mul_transform(*a)
                }
            }
            None => transform,
        };

        // The tile's center when it has one: a model origin at the Earth's
        // center (absolute Draco positions) has no geodetic normal.
        let surface_point =
            aabb.map_or_else(|| transform.transform_point(Vec3::ZERO), |aabb| aabb.center);
        let model_transform_inv = transform.compute_matrix().inverse();
        let aabb = match aabb {
            Some(aabb) => Aabb {
                center: model_transform_inv.transform_point3(aabb.center),
                extents: aabb.extents,
            },
            None => Aabb::default(),
        };
        if let Some(material_internal) = material.internal.as_mut() {
            let geodetic_normal: Vec3 = WGS84_64
                .geodetic_surface_normal_from_vec3(surface_point.into())
                .into();

            material_internal.point_cloud_geodetic_normal = geodetic_normal.normalize_or_zero();
        }

        let entity = commands.spawn((
            ModelMarker,
            layer_id.clone(),
            RenderableFeature::Model {
                coordinates: geometry.coords,
                crs: geometry.crs.clone(),
                material: material.clone(),
                transform,
                feature_id: entity,
                render_info: ModelRenderInformation { is_rendered: false },
                bin: bin.cloned(),
                metadata: metadata.map(|m| m.0.clone()),
                feature_id_sets: feature_id_sets.map(|s| s.0.clone()),
                geometry: TransferableModelGeometry {
                    batch_ids: Some(TransferableFloatAttribute {
                        data: global_batch_ids.handle,
                        size: 1,
                    }),
                },
                aabb,
                feature_batch_id: feature_batch_id.0,
                active: inactive.is_none(),
                batch_length: global_batch_ids.batch_length,
            },
        ));

        if let Some(f) = feature_id.as_mut() {
            f.0 = Some(entity.id());
        }

        layer_store.add(layer_id.0.clone(), entity.id());

        feature_batch_id_map.add(entity.id(), global_batch_ids.clone());
    }
}

#[allow(clippy::type_complexity)]
pub fn remove_batched_feature(
    mut commands: Commands,
    mut removed_renderable_features: Query<&mut RenderableFeature>,
    removed_features: Query<
        (
            Entity,
            &FeatureId,
            &ModelBin,
            Option<&FeatureBatchId>,
            Option<&GlobalBatchIds>,
        ),
        With<Deleted>,
    >,
    mut buf: ResMut<BufferStore>,
    mut batch_table_res: ResMut<BatchTable>,
    mut feature_batch_id_map: ResMut<FeatureBatchIdMap>,
) {
    for (feature_id, rendered_feature_id, model_bin, feature_batch_id, global_batch_ids) in
        &removed_features
    {
        if let Some(rendered_feature_id) = rendered_feature_id.0 {
            feature_batch_id_map.remove(&rendered_feature_id, &mut buf, &mut batch_table_res);
            if let Ok(mut feature) = removed_renderable_features.get_mut(rendered_feature_id) {
                feature.destroy(&mut buf, &mut batch_table_res);
            }
        }

        if let Some(global_batch_ids) = global_batch_ids {
            global_batch_ids.destroy(&mut buf, &mut batch_table_res);
        }
        if let Some(feature_batch_id) = feature_batch_id {
            batch_table_res.remove(&feature_batch_id.0);
        }

        buf.remove(&model_bin.handle);
        commands.entity(feature_id).despawn();
    }
}

#[cfg(test)]
mod tests {
    use bevy_app::{App, Update};
    use navara_core::CRS;

    use super::*;

    /// Whether the model `transfer_mesh` makes of a geometry spawned with
    /// `inactive` starts active.
    fn starts_active(inactive: bool) -> bool {
        let mut app = App::new();
        app.init_resource::<FeatureBatchIdMap>()
            .init_resource::<LayerStore>()
            .add_systems(Update, transfer_mesh);
        let mut geometry = app.world_mut().spawn((
            LayerId("layer".to_string()),
            FeatureId::default(),
            FeatureBatchId(0),
            GlobalBatchIds::default(),
            ModelGeometry {
                coords: Vec3::ZERO,
                crs: CRS::Geocentric,
            },
            ModelMaterial::default(),
        ));
        if inactive {
            geometry.insert(ModelInactive);
        }
        let geometry = geometry.id();
        app.update();
        let renderable = app.world().get::<FeatureId>(geometry).unwrap().0.unwrap();
        matches!(
            app.world().get::<RenderableFeature>(renderable),
            Some(RenderableFeature::Model { active: true, .. })
        )
    }

    /// A model whose geometry is marked inactive starts inactive, so the
    /// frontend builds it hidden; the others start active.
    #[test]
    fn it_should_start_a_model_inactive_when_its_geometry_is_marked() {
        assert!(!starts_active(true));
        assert!(starts_active(false));
    }
}
