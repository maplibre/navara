//! The metadata of an implicit tiling subtree that replaces what
//! subdivision computes for its tiles: the bounding volume and geometric
//! error semantics of its tile property table.
//! standard: 3D Tiles 1.1 §3D Metadata Semantic Reference, Tile
//! ref: https://github.com/CesiumGS/3d-tiles/blob/b4eedf8fa441beb7360d25d30903a6672cff5f1e/specification/Metadata/Semantics/README.adoc

use serde_json::Value;

use crate::metadata_value::{component_size, encode_no_data, read_raw_f64_at, transform_component};

/// A bounding volume a tile's metadata gives, as in `boundingVolume`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TileVolume {
    Box([f64; 12]),
    Region([f64; 6]),
    Sphere([f64; 4]),
}

/// What a tile's metadata gives in place of the values subdivision
/// computes; `None` where it gives none.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TileOverrides {
    /// The first given of `TILE_BOUNDING_BOX`, `_REGION` and `_SPHERE`.
    pub volume: Option<TileVolume>,
    pub minimum_height: Option<f64>,
    pub maximum_height: Option<f64>,
    pub geometric_error: Option<f64>,
}

/// The columns of a subtree's tile property table with those semantics.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TileSemantics {
    bounding_box: Option<Column<12>>,
    bounding_region: Option<Column<6>>,
    bounding_sphere: Option<Column<4>>,
    minimum_height: Option<Column<1>>,
    maximum_height: Option<Column<1>>,
    geometric_error: Option<Column<1>>,
}

impl TileSemantics {
    /// The semantics of `table`, a property table or the 1.0
    /// `3DTILES_metadata` extension of a subtree, whose class is in
    /// `schema`. `view` returns the bytes of a buffer view.
    ///
    /// A property that does not fit its semantic is left out, so that its
    /// tiles keep the computed values; `None` when none is left.
    pub(crate) fn read<'a>(
        table: &Value,
        schema: &Value,
        view: impl Fn(usize) -> Option<&'a [u8]>,
    ) -> Option<Self> {
        let class = schema.get("classes")?.get(table.get("class")?.as_str()?)?;
        let mut semantics = Self::default();
        for (name, definition) in class.get("properties")?.as_object()? {
            let Some(semantic) = definition.get("semantic").and_then(Value::as_str) else {
                continue;
            };
            let property = table.get("properties").and_then(|p| p.get(name));
            match semantic {
                "TILE_BOUNDING_BOX" => {
                    semantics.bounding_box = Column::read(definition, property, &view);
                }
                "TILE_BOUNDING_REGION" => {
                    semantics.bounding_region = Column::read(definition, property, &view);
                }
                "TILE_BOUNDING_SPHERE" => {
                    semantics.bounding_sphere = Column::read(definition, property, &view);
                }
                "TILE_MINIMUM_HEIGHT" => {
                    semantics.minimum_height = Column::read(definition, property, &view);
                }
                "TILE_MAXIMUM_HEIGHT" => {
                    semantics.maximum_height = Column::read(definition, property, &view);
                }
                "TILE_GEOMETRIC_ERROR" => {
                    semantics.geometric_error = Column::read(definition, property, &view);
                }
                _ => {}
            }
        }
        (semantics != Self::default()).then_some(semantics)
    }

    /// The values in `row`.
    pub(crate) fn at(&self, row: usize) -> TileOverrides {
        fn value<const N: usize>(column: &Option<Column<N>>, row: usize) -> Option<[f64; N]> {
            column.as_ref()?.get(row)
        }
        let scalar = |column| value::<1>(column, row).map(|[v]| v);
        TileOverrides {
            volume: value(&self.bounding_box, row)
                .map(TileVolume::Box)
                .or_else(|| value(&self.bounding_region, row).map(TileVolume::Region))
                .or_else(|| value(&self.bounding_sphere, row).map(TileVolume::Sphere)),
            minimum_height: scalar(&self.minimum_height),
            maximum_height: scalar(&self.maximum_height),
            geometric_error: scalar(&self.geometric_error),
        }
    }
}

/// A numeric column of `N` components per row: a `SCALAR`, or, where `N`
/// is not 1, a fixed-length array of them.
#[derive(Clone, Debug, PartialEq)]
struct Column<const N: usize> {
    /// `None` when the table omits the property: every row is `default`.
    values: Option<Box<[u8]>>,
    component_type: String,
    no_data: Option<Vec<u8>>,
    /// In final form, as the schema gives it.
    default: Option<[f64; N]>,
    normalized: bool,
    offset: Option<[f64; N]>,
    scale: Option<[f64; N]>,
}

impl<const N: usize> Column<N> {
    fn read<'a>(
        definition: &Value,
        property: Option<&Value>,
        view: impl Fn(usize) -> Option<&'a [u8]>,
    ) -> Option<Self> {
        let is_array = definition.get("array").and_then(Value::as_bool) == Some(true);
        let count = definition.get("count").and_then(Value::as_u64);
        let fits = if N == 1 {
            !is_array
        } else {
            is_array && count == Some(N as u64)
        };
        let component_type = definition.get("componentType")?.as_str()?;
        if definition.get("type")?.as_str()? != "SCALAR"
            || !fits
            || component_size(component_type) == 0
        {
            return None;
        }
        let default = definition.get("default").and_then(components);
        let values = match property {
            Some(property) => {
                // `bufferView` in `3DTILES_metadata`.
                let index = property
                    .get("values")
                    .or_else(|| property.get("bufferView"));
                Some(view(usize::try_from(index?.as_u64()?).ok()?)?.into())
            }
            None => {
                default?;
                None
            }
        };
        // Those of the table replace those of the class. `None` when it does
        // not fit, `Some(None)` when there is none.
        let transform = |key| {
            property
                .and_then(|p| p.get(key))
                .or_else(|| definition.get(key))
                .map_or(Some(None), |v| components(v).map(Some))
        };
        let no_data = match definition.get("noData") {
            Some(value) => {
                components::<N>(value)?;
                // One the component type cannot hold is no value's.
                encode_no_data(value, component_type)
            }
            None => None,
        };
        Some(Self {
            values,
            component_type: component_type.to_owned(),
            no_data,
            default,
            normalized: definition.get("normalized").and_then(Value::as_bool) == Some(true),
            offset: transform("offset")?,
            scale: transform("scale")?,
        })
    }

    /// The value of `row`; `None` when it has none, or one that is not
    /// finite, which no volume or error can be.
    fn get(&self, row: usize) -> Option<[f64; N]> {
        let Some(values) = &self.values else {
            return self.default;
        };
        let size = component_size(&self.component_type);
        let start = row.checked_mul(N * size)?;
        let raw = values.get(start..start.checked_add(N * size)?)?;
        if self.no_data.as_deref() == Some(raw) {
            return self.default;
        }
        let mut value = [0.; N];
        for (i, component) in value.iter_mut().enumerate() {
            *component = transform_component(
                read_raw_f64_at(raw, i * size, &self.component_type)?,
                self.normalized.then_some(self.component_type.as_str()),
                self.offset.map(|v| v[i]),
                self.scale.map(|v| v[i]),
            );
        }
        value.iter().all(|v| v.is_finite()).then_some(value)
    }
}

/// The `N` numbers of a JSON array, or, where `N` is 1, a number.
fn components<const N: usize>(value: &Value) -> Option<[f64; N]> {
    if N == 1 {
        return value.as_f64().map(|v| [v; N]);
    }
    let values: Vec<f64> = value
        .as_array()?
        .iter()
        .map(Value::as_f64)
        .collect::<Option<_>>()?;
    values.try_into().ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// The overrides of the first rows of a table with one property `p`,
    /// `definition` in the class and `property` in the table, whose buffer
    /// view 0 is `values`.
    fn read<const ROWS: usize>(
        definition: Value,
        property: Option<Value>,
        values: &[u8],
    ) -> [TileOverrides; ROWS] {
        let schema = json!({ "classes": { "tile": { "properties": { "p": definition } } } });
        let mut table = json!({ "class": "tile" });
        if let Some(property) = property {
            table["properties"] = json!({ "p": property });
        }
        let view = |index| (index == 0).then_some(values);
        let semantics = TileSemantics::read(&table, &schema, view);
        std::array::from_fn(|row| semantics.as_ref().map(|s| s.at(row)).unwrap_or_default())
    }

    fn f64_bytes(values: &[f64]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    const NONE: TileOverrides = TileOverrides {
        volume: None,
        minimum_height: None,
        maximum_height: None,
        geometric_error: None,
    };

    /// `normalized`, `offset` and `scale` apply, those of the table in
    /// place of the class's.
    /// standard: 3D Tiles 1.1 §3D Metadata, Normalized Values, Offset and Scale
    #[test]
    fn it_should_transform_values() {
        let definition = json!({
            "type": "SCALAR", "componentType": "UINT8", "normalized": true,
            "offset": 10, "scale": 100, "semantic": "TILE_MAXIMUM_HEIGHT",
        });
        let heights = |property| {
            read::<2>(definition.clone(), Some(property), &[0, 255]).map(|o| o.maximum_height)
        };
        assert_eq!(heights(json!({ "values": 0 })), [Some(10.), Some(110.)]);
        assert_eq!(
            heights(json!({ "values": 0, "offset": -5, "scale": 1 })),
            [Some(-5.), Some(-4.)]
        );
        let definition = json!({
            "type": "SCALAR", "componentType": "INT16", "array": true, "count": 4,
            "offset": [1, 2, 3, 4], "scale": [1, 10, 100, 1000], "semantic": "TILE_BOUNDING_SPHERE",
        });
        let values: Vec<u8> = [1i16, 1, 1, 1]
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let [sphere] = read(definition, Some(json!({ "values": 0 })), &values);
        assert_eq!(
            sphere.volume,
            Some(TileVolume::Sphere([2., 12., 103., 1004.]))
        );
    }

    /// A `noData` value, or a property the table leaves out, gives the
    /// class's `default`, and without one the computed value stays.
    /// standard: 3D Tiles 1.1 §3D Metadata, No Data Values and Default Values; §3D Metadata Semantic Reference, Tile
    #[test]
    fn it_should_give_the_default_for_missing_values() {
        let definition = json!({
            "type": "SCALAR", "componentType": "FLOAT32", "noData": 0.1,
            "semantic": "TILE_GEOMETRIC_ERROR",
        });
        let mut with_default = definition.clone();
        with_default["default"] = json!(7);
        let values: Vec<u8> = [0.1f32, 5.].iter().flat_map(|v| v.to_le_bytes()).collect();
        let errors = |definition: &Value, property| {
            read::<2>(definition.clone(), property, &values).map(|o| o.geometric_error)
        };
        let property = Some(json!({ "values": 0 }));
        assert_eq!(errors(&definition, property.clone()), [None, Some(5.)]);
        assert_eq!(errors(&with_default, property), [Some(7.), Some(5.)]);
        assert_eq!(errors(&definition, None), [None, None]);
        assert_eq!(errors(&with_default, None), [Some(7.), Some(7.)]);
    }

    /// A box is used before a region, and a region before a sphere, as in
    /// CesiumJS:
    /// <https://github.com/CesiumGS/cesium/blob/b982cf73c94432673bc351dd681e7554687ff6e7/packages/engine/Source/Scene/BoundingVolumeSemantics.js>
    #[test]
    fn it_should_use_one_volume_of_several() {
        let volume = |names: &[(&str, usize)]| {
            let properties: serde_json::Map<_, _> = names
                .iter()
                .map(|(name, count)| {
                    let property = json!({
                        "type": "SCALAR", "componentType": "FLOAT64", "array": true,
                        "count": count, "semantic": name, "default": vec![1; *count],
                    });
                    (name.to_string(), property)
                })
                .collect();
            let schema = json!({ "classes": { "tile": { "properties": properties } } });
            let table = json!({ "class": "tile" });
            TileSemantics::read(&table, &schema, |_| None)
                .unwrap()
                .at(0)
                .volume
        };
        let (box_, region) = (("TILE_BOUNDING_BOX", 12), ("TILE_BOUNDING_REGION", 6));
        let sphere = ("TILE_BOUNDING_SPHERE", 4);
        assert_eq!(
            volume(&[sphere, region, box_]),
            Some(TileVolume::Box([1.; 12]))
        );
        assert_eq!(volume(&[sphere, region]), Some(TileVolume::Region([1.; 6])));
        assert_eq!(volume(&[sphere]), Some(TileVolume::Sphere([1.; 4])));
    }

    /// A row past the values, or whose value is not finite, keeps the
    /// computed value.
    #[test]
    fn it_should_leave_out_rows_without_a_usable_value() {
        let definition = json!({
            "type": "SCALAR", "componentType": "FLOAT64", "semantic": "TILE_GEOMETRIC_ERROR",
        });
        let values = f64_bytes(&[f64::NAN, f64::INFINITY, 3.]);
        let errors =
            read::<4>(definition, Some(json!({ "values": 0 })), &values).map(|o| o.geometric_error);
        assert_eq!(errors, [None, None, Some(3.), None]);
    }

    /// A property whose type is not its semantic's, or whose values are not
    /// in the subtree, is left out.
    /// standard: 3D Tiles 1.1 §3D Metadata Semantic Reference, Tile
    #[test]
    fn it_should_leave_out_a_property_that_does_not_fit_its_semantic() {
        let values = f64_bytes(&[1.; 24]);
        let fitting = json!({
            "type": "SCALAR", "componentType": "FLOAT64", "array": true, "count": 12,
            "semantic": "TILE_BOUNDING_BOX",
        });
        let property = json!({ "values": 0 });
        let [given] = read(fitting.clone(), Some(property.clone()), &values);
        assert_eq!(given.volume, Some(TileVolume::Box([1.; 12])));
        for (key, value) in [
            ("count", json!(6)),
            ("array", json!(false)),
            ("type", json!("VEC3")),
            ("componentType", json!("STRING")),
        ] {
            let mut definition = fitting.clone();
            definition[key] = value;
            let read = read(definition, Some(property.clone()), &values);
            assert_eq!(read, [NONE], "{key}");
        }
        assert_eq!(read(fitting, Some(json!({ "values": 1 })), &values), [NONE]);
        let scalar = json!({
            "type": "SCALAR", "componentType": "FLOAT64", "array": true, "count": 1,
            "semantic": "TILE_MINIMUM_HEIGHT",
        });
        assert_eq!(read(scalar, Some(property.clone()), &values), [NONE]);

        // Values without their transform would be other volumes.
        for (key, value) in [
            ("offset", json!(1)),
            ("scale", json!("1000")),
            ("scale", json!([1, 2])),
            ("noData", json!(0)),
        ] {
            let mut definition = json!({
                "type": "SCALAR", "componentType": "FLOAT64", "array": true, "count": 4,
                "semantic": "TILE_BOUNDING_SPHERE",
            });
            definition[key] = value;
            let read = read(definition, Some(property.clone()), &values);
            assert_eq!(read, [NONE], "{key}");
        }
    }
}
