use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use navara_glb::{BinaryReader, GLB_HEADER_SIZE, Glb};
use serde_json::Value;

use super::data::{PropertyColumnData, PropertyTableData, encode_no_data, infer_component_type};

/// Features are picked through 24-bit ids, so no tile can use more.
const MAX_FEATURE_COUNT: u32 = 0xff_ffff;

fn property_table_of(set: &Value) -> Option<usize> {
    Some(set.get("propertyTable")?.as_u64()? as usize)
}

/// Which `EXT_mesh_features` feature ID sets a 3D Tiles source exposes (the
/// source's `featureIdLabels`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeatureIdLabels {
    /// The sets with these labels.
    Labels(Vec<String>),
    /// Every set.
    All,
}

impl FeatureIdLabels {
    fn matches(&self, label: &str) -> bool {
        match self {
            Self::Labels(labels) => labels.iter().any(|l| l == label),
            Self::All => true,
        }
    }
}

/// One `EXT_mesh_features` feature ID set of a glTF, unified across its
/// primitives by label.
#[derive(Debug, Clone, PartialEq)]
pub struct FeatureIdSet {
    /// Its `label`, or `featureId_{N}` with `N` its index in the primitive's
    /// `featureIds`, as CesiumJS names it.
    pub label: String,
    /// Whether the IDs come from a feature ID texture.
    pub texture: bool,
    /// Largest `featureCount` among its declarations, at most the rows of its
    /// property table and [`MAX_FEATURE_COUNT`].
    pub feature_count: u32,
    /// Index into `EXT_structural_metadata.propertyTables`.
    pub property_table: Option<usize>,
    pub null_feature_id: Option<u64>,
}

/// Moves the set whose IDs become the batch ordinals to the front: the one
/// with the most features, since one feature of a coarser set spans several
/// of it. Ties keep declaration order.
pub fn primary_first(sets: &mut [FeatureIdSet]) {
    let primary = sets
        .iter()
        .enumerate()
        .max_by_key(|(index, set)| (set.feature_count, std::cmp::Reverse(*index)))
        .map(|(index, _)| index);
    if let Some(primary) = primary {
        sets[..=primary].rotate_right(1);
    }
}

/// Parses a GLB binary and provides methods for extracting 3D Tiles 1.1
/// feature metadata from EXT_mesh_features and EXT_structural_metadata.
pub struct GlbSchemaParser<'a> {
    /// The parsed glTF JSON.
    pub json: Value,
    /// The binary chunk data, if present.
    pub binary: Option<&'a [u8]>,
    /// Byte offset where the BIN chunk **data** starts within the full GLB binary
    /// (i.e. after the 8-byte chunk header: chunk_length + chunk_type).
    pub bin_data_start: usize,
}

impl<'a> GlbSchemaParser<'a> {
    /// Parses a GLB binary into its JSON and binary chunks.
    ///
    /// Uses `navara_glb::Glb` for JSON chunk parsing and extracts
    /// the binary chunk via offset calculation from the raw bytes.
    pub fn new(glb_bin: &'a [u8]) -> Option<Self> {
        let glb = Glb::from_data(glb_bin).ok()?;
        let json = glb.0.json_chunk.data;

        // Extract binary chunk: skip header(12) + JSON chunk header(8) + JSON data
        let chunk_header_size = 8; // chunk_length(4) + chunk_type(4)
        let json_chunk_length = glb_bin
            .get(GLB_HEADER_SIZE..GLB_HEADER_SIZE + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)?;
        let bin_data_start = GLB_HEADER_SIZE + chunk_header_size + json_chunk_length;

        // GLB BIN chunk type magic: 0x004E4942 ("BIN\0" in little-endian)
        const GLB_CHUNK_TYPE_BIN: u32 = 0x004E4942;

        let (binary, bin_data_start) = if glb_bin.len() >= bin_data_start + chunk_header_size {
            let bin_chunk_length = u32::from_le_bytes([
                glb_bin[bin_data_start],
                glb_bin[bin_data_start + 1],
                glb_bin[bin_data_start + 2],
                glb_bin[bin_data_start + 3],
            ]) as usize;
            let bin_chunk_type = u32::from_le_bytes([
                glb_bin[bin_data_start + 4],
                glb_bin[bin_data_start + 5],
                glb_bin[bin_data_start + 6],
                glb_bin[bin_data_start + 7],
            ]);
            if bin_chunk_type != GLB_CHUNK_TYPE_BIN {
                (None, bin_data_start + chunk_header_size)
            } else {
                let data_start = bin_data_start + chunk_header_size;
                let bin_data_end = data_start + bin_chunk_length;
                if glb_bin.len() >= bin_data_end {
                    (Some(&glb_bin[data_start..bin_data_end]), data_start)
                } else {
                    (None, data_start)
                }
            }
        } else {
            (None, bin_data_start + chunk_header_size)
        };

        Some(Self {
            json,
            binary,
            bin_data_start,
        })
    }

    /// The first feature ID set of each node's `EXT_instance_features`, then
    /// of each primitive's `EXT_mesh_features`: the sets a renderer reads by
    /// default.
    fn default_feature_id_sets(&self) -> impl Iterator<Item = &Value> {
        fn first<'v>(owner: &'v Value, extension: &str) -> Option<&'v Value> {
            owner
                .get("extensions")?
                .get(extension)?
                .get("featureIds")?
                .as_array()?
                .first()
        }
        let array = |key: &str| {
            self.json
                .get(key)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        };
        let instance_sets = array("nodes").filter_map(|node| first(node, "EXT_instance_features"));
        let primitive_sets = array("meshes")
            .filter_map(|mesh| mesh.get("primitives")?.as_array())
            .flatten()
            .filter_map(|primitive| first(primitive, "EXT_mesh_features"));
        instance_sets.chain(primitive_sets)
    }

    /// Largest `featureCount` of the default feature ID sets referencing
    /// [`Self::property_table_index`], at most the rows of that table (as
    /// CesiumJS) and [`MAX_FEATURE_COUNT`]; 0 without one. Only those sets
    /// have features.
    pub fn feature_count(&self) -> u32 {
        let table = self.property_table_index();
        let limit = table
            .and_then(|index| self.property_table_rows(index))
            .map_or(MAX_FEATURE_COUNT.into(), |rows| {
                rows.min(MAX_FEATURE_COUNT.into())
            });
        self.default_feature_id_sets()
            .filter(|set| property_table_of(set) == table)
            .filter_map(|set| set.get("featureCount")?.as_u64())
            .max()
            .map_or(0, |count| count.min(limit) as u32)
    }

    /// The `count` of a property table, at most the rows its largest column
    /// can hold: a row takes at least one bit (BOOLEAN), and a column at
    /// least its values, array offsets and string offsets.
    fn property_table_rows(&self, index: usize) -> Option<u64> {
        let table = self
            .json
            .get("extensions")?
            .get("EXT_structural_metadata")?
            .get("propertyTables")?
            .get(index)?;
        let count = table.get("count")?.as_u64()?;
        let Some(columns) = table.get("properties").and_then(Value::as_object) else {
            return Some(count);
        };
        let column_bytes = |column: &Value| -> usize {
            ["values", "arrayOffsets", "stringOffsets"]
                .into_iter()
                .filter_map(|key| column.get(key)?.as_u64())
                .map(|view| self.buffer_view_range(view as usize).len())
                .sum()
        };
        match columns.values().map(column_bytes).max() {
            Some(bytes) => Some(count.min(bytes as u64 * 8)),
            None => Some(count),
        }
    }

    /// A buffer view as a byte range within the BIN chunk; empty when it
    /// does not fit.
    fn buffer_view_range(&self, index: usize) -> Range<usize> {
        let binary_len = self.binary.map_or(0, <[u8]>::len);
        let Some(view) = self
            .json
            .get("bufferViews")
            .and_then(|views| views.get(index))
        else {
            return 0..0;
        };
        let byte_offset = view.get("byteOffset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let byte_length = view.get("byteLength").and_then(Value::as_u64).unwrap_or(0) as usize;
        match byte_offset.checked_add(byte_length) {
            Some(end) if end <= binary_len => byte_offset..end,
            _ => 0..0,
        }
    }

    /// `propertyTable` of the first default feature ID set with one.
    pub fn property_table_index(&self) -> Option<usize> {
        self.default_feature_id_sets().find_map(property_table_of)
    }

    /// The `EXT_mesh_features` sets `labels` selects, in declaration order.
    /// The first declaration of a label gives its property table, texture and
    /// null feature ID, since the label names one set across primitives; a
    /// declaration of the label that indexes another table is not that set.
    pub fn feature_id_sets(&self, labels: &FeatureIdLabels) -> Vec<FeatureIdSet> {
        let declarations = self
            .json
            .get("meshes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|mesh| mesh.get("primitives")?.as_array())
            .flatten()
            .filter_map(|primitive| {
                primitive
                    .get("extensions")?
                    .get("EXT_mesh_features")?
                    .get("featureIds")?
                    .as_array()
            })
            .flat_map(|sets| sets.iter().enumerate());

        let mut sets: Vec<FeatureIdSet> = Vec::new();
        for (index, set) in declarations {
            let label = set
                .get("label")
                .and_then(Value::as_str)
                .map_or_else(|| format!("featureId_{index}"), str::to_owned);
            if !labels.matches(&label) {
                continue;
            }
            let feature_count = set.get("featureCount").and_then(Value::as_u64).unwrap_or(0);
            let feature_count = feature_count.min(MAX_FEATURE_COUNT.into()) as u32;
            if let Some(known) = sets.iter_mut().find(|s| s.label == label) {
                if known.property_table == property_table_of(set) {
                    known.feature_count = known.feature_count.max(feature_count);
                }
                continue;
            }
            sets.push(FeatureIdSet {
                label,
                texture: set.get("texture").is_some(),
                feature_count,
                property_table: property_table_of(set),
                null_feature_id: set.get("nullFeatureId").and_then(Value::as_u64),
            });
        }
        for set in &mut sets {
            if let Some(rows) = set
                .property_table
                .and_then(|index| self.property_table_rows(index))
            {
                set.feature_count = set.feature_count.min(rows as u32);
            }
        }
        sets
    }

    /// Extracts PropertyTable data from EXT_structural_metadata.
    ///
    /// Reads `extensions.EXT_structural_metadata.propertyTables[propertyTableIndex]`.
    /// An optional `tileset_schema` can be provided for tileset-level schema resolution.
    pub fn property_table(
        &self,
        property_table_index: usize,
        tileset_schema: Option<&Value>,
    ) -> Option<PropertyTableData> {
        let metadata = self
            .json
            .get("extensions")
            .and_then(|e| e.get("EXT_structural_metadata"))?;

        let property_tables = metadata
            .get("propertyTables")
            .and_then(|pt| pt.as_array())?;

        let table = property_tables.get(property_table_index)?;
        let count = table.get("count").and_then(|c| c.as_u64())? as u32;

        // Resolve type info from the schema class definition.
        // In 3D Tiles 1.1, the schema can be defined either:
        // 1. Inline in the glTF's EXT_structural_metadata extension
        // 2. At the tileset.json level (more common)
        let class_name = table.get("class").and_then(|c| c.as_str());
        let gltf_schema = metadata.get("schema");
        let schema = gltf_schema.or(tileset_schema);
        let schema_class_props = class_name.and_then(|cn| {
            schema
                .and_then(|s| s.get("classes"))
                .and_then(|c| c.get(cn))
                .and_then(|cls| cls.get("properties"))
        });

        // `properties` is optional: a table without it omits every class property.
        let props_obj = table.get("properties").and_then(Value::as_object);

        let mut properties = HashMap::new();
        for (name, prop) in props_obj.into_iter().flatten() {
            let values_bv_index = match prop.get("values").and_then(|v| v.as_u64()) {
                Some(idx) => idx as usize,
                None => continue,
            };

            let values_range = self.buffer_view_range(values_bv_index);

            // Look up type info from the schema class property definition
            let schema_prop = schema_class_props.and_then(|p| p.get(name));

            let (component_type, element_type) = match schema_prop {
                Some(sp) => schema_types(sp),
                // No schema available: infer type from buffer size and feature count
                None => infer_component_type(values_range.len(), count),
            };

            // Resolve stringOffsets buffer view for STRING properties (per 3D Tiles 1.1 spec)
            let string_offsets_range = prop
                .get("stringOffsets")
                .and_then(|v| v.as_u64())
                .map(|idx| self.buffer_view_range(idx as usize));

            let string_offset_type = prop
                .get("stringOffsetType")
                .and_then(|v| v.as_str())
                .unwrap_or("UINT32")
                .to_string();

            // Spec: noData is a sentinel value indicating missing data.
            let no_data_json = schema_prop.and_then(|sp| sp.get("noData"));
            let no_data = no_data_json.and_then(|nd| encode_no_data(nd, &component_type));
            let string_no_data = if element_type == "STRING" {
                no_data_json
                    .and_then(|nd| nd.as_str())
                    .map(|s| s.to_string())
            } else {
                None
            };
            let default = schema_prop.and_then(|sp| sp.get("default")).cloned();

            // Spec: normalized, offset, and scale transform raw values.
            let normalized = schema_prop
                .and_then(|sp| sp.get("normalized"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            // Property table entry's offset/scale override schema class property's.
            let prop_offset = parse_offset_scale(prop.get("offset"))
                .or_else(|| parse_offset_scale(schema_prop.and_then(|sp| sp.get("offset"))));

            let prop_scale = parse_offset_scale(prop.get("scale"))
                .or_else(|| parse_offset_scale(schema_prop.and_then(|sp| sp.get("scale"))));

            properties.insert(
                name.clone(),
                PropertyColumnData {
                    values_range,
                    component_type,
                    element_type,
                    no_data,
                    string_no_data,
                    default,
                    string_offsets_range,
                    string_offset_type,
                    normalized,
                    offset: prop_offset,
                    scale: prop_scale,
                    omitted: false,
                },
            );
        }

        // Spec: a class property the table omits is `noData` in every row, so
        // it reads as its `default`; without one it stays absent, as in CesiumJS.
        let class_props = schema_class_props.and_then(Value::as_object);
        for (name, schema_prop) in class_props.into_iter().flatten() {
            let Some(default) = schema_prop.get("default") else {
                continue;
            };
            if properties.contains_key(name) {
                continue;
            }
            let (component_type, element_type) = schema_types(schema_prop);
            properties.insert(
                name.clone(),
                PropertyColumnData {
                    values_range: 0..0,
                    component_type,
                    element_type,
                    no_data: None,
                    string_no_data: None,
                    default: Some(default.clone()),
                    string_offsets_range: None,
                    string_offset_type: "UINT32".to_owned(),
                    normalized: false,
                    offset: None,
                    scale: None,
                    omitted: true,
                },
            );
        }

        Some(PropertyTableData {
            count,
            properties: Arc::new(properties),
        })
    }
}

/// `(componentType, type)` of a schema class property.
fn schema_types(schema_prop: &Value) -> (String, String) {
    let component_type = schema_prop
        .get("componentType")
        .and_then(Value::as_str)
        .unwrap_or("");
    let element_type = schema_prop
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("SCALAR");
    (component_type.to_owned(), element_type.to_owned())
}

/// Parse an offset or scale value from JSON. Per spec, this can be a single number (SCALAR)
/// or an array of numbers (VEC/MAT types).
fn parse_offset_scale(value: Option<&Value>) -> Option<Vec<f64>> {
    let v = value?;
    if let Some(n) = v.as_f64() {
        return Some(vec![n]);
    }
    if let Some(arr) = v.as_array() {
        let nums: Vec<f64> = arr.iter().filter_map(|e| e.as_f64()).collect();
        if !nums.is_empty() {
            return Some(nums);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // =========================================================================
    // feature_count
    // =========================================================================

    fn make_parser_from_json(gltf_json: Value) -> GlbSchemaParser<'static> {
        GlbSchemaParser {
            json: gltf_json,
            binary: None,
            bin_data_start: 0,
        }
    }

    fn make_parser_with_binary<'a>(gltf_json: Value, binary: &'a [u8]) -> GlbSchemaParser<'a> {
        GlbSchemaParser {
            json: gltf_json,
            binary: Some(binary),
            bin_data_start: 0,
        }
    }

    #[test]
    fn test_feature_count_with_vertex_attribute() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "attributes": { "POSITION": 0, "_FEATURE_ID_0": 1 },
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{
                                "featureCount": 10,
                                "attribute": 0,
                                "propertyTable": 0,
                                "label": "buildings"
                            }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), 10);
    }

    #[test]
    fn test_feature_count_implicit_index() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{
                                "featureCount": 100
                            }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), 100);
    }

    // standard: EXT_mesh_features "Feature ID by Texture Coordinates"
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features#feature-id-by-texture-coordinates
    #[test]
    fn test_feature_count_with_texture() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{
                                "featureCount": 4,
                                "texture": { "index": 1, "texCoord": 0, "channels": [0] },
                                "propertyTable": 0
                            }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), 4);
        assert_eq!(parser.property_table_index(), Some(0));
    }

    fn texture_ids_with_table(feature_count: u64, table: Value) -> Value {
        json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{
                                "featureCount": feature_count,
                                "texture": { "index": 0 },
                                "propertyTable": 0
                            }]
                        }
                    }
                }]
            }],
            "extensions": {
                "EXT_structural_metadata": { "propertyTables": [table] }
            },
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 4 },
                { "byteOffset": 4, "byteLength": 4 }
            ]
        })
    }

    // standard: EXT_structural_metadata "Property Tables" (feature IDs index
    // the table's rows; CesiumJS takes `count` as the feature count)
    // ref: https://github.com/CesiumGS/glTF/tree/3d-tiles-next/extensions/2.0/Vendor/EXT_structural_metadata#property-tables
    #[test]
    fn test_feature_count_is_capped_to_property_table_count() {
        let binary = [0u8; 8];
        let parser = make_parser_with_binary(
            texture_ids_with_table(
                10,
                json!({ "count": 3, "properties": { "a": { "values": 0 } } }),
            ),
            &binary,
        );
        assert_eq!(parser.feature_count(), 3);
    }

    /// A count read from data is bounded by the input bytes that back it
    /// before it sizes an allocation or takes IDs from a shared space: wasm32
    /// aborts on a failed allocation, and the 24-bit pick ID space is shared
    /// by the session. TS that sizes a buffer from a count Rust passes on
    /// relies on the same bound, and a constant cap bounds a count only where
    /// filling the cap is harmless.
    #[test]
    fn test_feature_count_is_bounded_by_property_table_bytes() {
        let binary = [0u8; 8];
        let parser = make_parser_with_binary(
            texture_ids_with_table(
                u32::MAX.into(),
                json!({
                    "count": u32::MAX,
                    "properties": {
                        "a": { "values": 0 },
                        "b": { "values": 1, "stringOffsets": 0 }
                    }
                }),
            ),
            &binary,
        );
        // One bit per row of the largest column, "b" (8 bytes).
        assert_eq!(parser.feature_count(), 64);
    }

    #[test]
    fn test_feature_count_ignores_buffer_views_outside_the_binary() {
        let parser = make_parser_from_json(texture_ids_with_table(
            100,
            json!({ "count": 100, "properties": { "a": { "values": 0 } } }),
        ));
        assert_eq!(parser.feature_count(), 0);
    }

    // Without a property table nothing bounds the count by input; at least
    // stay within the pick ID space.
    #[test]
    fn test_feature_count_is_capped_to_pick_id_space() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{ "featureCount": u32::MAX }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), MAX_FEATURE_COUNT);
    }

    #[test]
    fn test_feature_count_multiple_feature_id_sets() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [
                                {
                                    "featureCount": 2,
                                    "nullFeatureId": 2,
                                    "attribute": 0,
                                    "propertyTable": 0,
                                    "label": "Forests"
                                },
                                {
                                    "featureCount": 9,
                                    "propertyTable": 1,
                                    "label": "Trees"
                                }
                            ]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), 2);
    }

    #[test]
    fn test_feature_count_no_meshes() {
        let parser = make_parser_from_json(json!({}));
        assert_eq!(parser.feature_count(), 0);
    }

    #[test]
    fn test_feature_count_no_extension() {
        let parser = make_parser_from_json(json!({
            "meshes": [{ "primitives": [{}] }]
        }));
        assert_eq!(parser.feature_count(), 0);
    }

    #[test]
    fn test_feature_count_skips_primitive_without_extension() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [
                    { "attributes": { "POSITION": 0 } },
                    {
                        "attributes": { "POSITION": 1 },
                        "extensions": {
                            "EXT_mesh_features": {
                                "featureIds": [{ "featureCount": 7 }]
                            }
                        }
                    }
                ]
            }]
        }));
        assert_eq!(parser.feature_count(), 7);
    }

    #[test]
    fn test_feature_count_empty_feature_ids() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": []
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), 0);
    }

    // =========================================================================
    // property_table_index
    // =========================================================================

    #[test]
    fn test_property_table_index_basic() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{
                                "featureCount": 10,
                                "attribute": 0,
                                "propertyTable": 0
                            }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.property_table_index(), Some(0));
    }

    #[test]
    fn test_property_table_index_uses_first_feature_id_set() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [
                                { "featureCount": 5, "propertyTable": 0 },
                                { "featureCount": 20, "propertyTable": 1 }
                            ]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.property_table_index(), Some(0));
    }

    #[test]
    fn test_property_table_index_none_when_absent() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{ "featureCount": 5 }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.property_table_index(), None);
    }

    #[test]
    fn test_property_table_index_no_meshes() {
        let parser = make_parser_from_json(json!({}));
        assert_eq!(parser.property_table_index(), None);
    }

    // =========================================================================
    // EXT_instance_features
    // =========================================================================

    #[test]
    fn test_feature_id_sets_of_another_property_table_have_no_features() {
        let parser = make_parser_from_json(json!({
            "nodes": [
                { "mesh": 0 },
                {
                    "mesh": 0,
                    "extensions": {
                        "EXT_instance_features": {
                            "featureIds": [
                                { "featureCount": 4, "propertyTable": 1 },
                                { "featureCount": 20, "attribute": 0, "propertyTable": 0 }
                            ]
                        }
                    }
                }
            ],
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{ "featureCount": 9, "attribute": 0, "propertyTable": 0 }]
                        }
                    }
                }]
            }]
        }));
        assert_eq!(parser.feature_count(), 4);
        assert_eq!(parser.property_table_index(), Some(1));
    }

    #[test]
    fn test_property_table_index_skips_sets_without_one() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [
                    { "extensions": { "EXT_mesh_features": { "featureIds": [{ "featureCount": 5 }] } } },
                    { "extensions": { "EXT_mesh_features": { "featureIds": [{ "featureCount": 5, "propertyTable": 0 }] } } }
                ]
            }]
        }));
        assert_eq!(parser.property_table_index(), Some(0));
    }

    // =========================================================================
    // property_table
    // =========================================================================

    fn make_tree_survey_gltf_json() -> Value {
        json!({
            "extensions": {
                "EXT_structural_metadata": {
                    "schema": {
                        "id": "TreeMetadata",
                        "classes": {
                            "tree": {
                                "properties": {
                                    "height": {
                                        "type": "SCALAR",
                                        "componentType": "FLOAT32"
                                    },
                                    "age": {
                                        "type": "SCALAR",
                                        "componentType": "UINT32"
                                    }
                                }
                            }
                        }
                    },
                    "propertyTables": [{
                        "name": "tree_survey",
                        "class": "tree",
                        "count": 3,
                        "properties": {
                            "height": { "values": 0 },
                            "age": { "values": 1 }
                        }
                    }]
                }
            },
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 12 },
                { "byteOffset": 12, "byteLength": 12 }
            ]
        })
    }

    fn make_tree_survey_binary() -> Vec<u8> {
        let mut bin = Vec::new();
        bin.extend_from_slice(&10.5f32.to_le_bytes());
        bin.extend_from_slice(&20.0f32.to_le_bytes());
        bin.extend_from_slice(&30.75f32.to_le_bytes());
        bin.extend_from_slice(&5u32.to_le_bytes());
        bin.extend_from_slice(&12u32.to_le_bytes());
        bin.extend_from_slice(&25u32.to_le_bytes());
        bin
    }

    #[test]
    fn test_property_table_resolves_types_from_schema_class() {
        let binary = make_tree_survey_binary();
        let parser = make_parser_with_binary(make_tree_survey_gltf_json(), &binary);
        let table = parser.property_table(0, None).unwrap();

        assert_eq!(table.count, 3);

        let height = table.properties.get("height").unwrap();
        assert_eq!(height.component_type, "FLOAT32");
        assert_eq!(height.element_type, "SCALAR");

        let age = table.properties.get("age").unwrap();
        assert_eq!(age.component_type, "UINT32");
        assert_eq!(age.element_type, "SCALAR");
    }

    #[test]
    fn test_property_table_reads_binary_via_buffer_views() {
        let binary = make_tree_survey_binary();
        let parser = make_parser_with_binary(make_tree_survey_gltf_json(), &binary);
        let table = parser.property_table(0, None).unwrap();

        let height = table.properties.get("height").unwrap();
        assert_eq!(height.values_range.len(), 12);

        let age = table.properties.get("age").unwrap();
        assert_eq!(age.values_range.len(), 12);
    }

    #[test]
    fn test_property_table_decodes_values() {
        let binary = make_tree_survey_binary();
        let parser = make_parser_with_binary(make_tree_survey_gltf_json(), &binary);
        let table = parser.property_table(0, None).unwrap();

        let props: Value = table.get_properties(0, &binary).unwrap();
        let map = props.as_object().unwrap();
        assert!((map["height"].as_f64().unwrap() - 10.5).abs() < 1e-6);
        assert_eq!(map["age"].as_u64(), Some(5));

        let props: Value = table.get_properties(2, &binary).unwrap();
        let map = props.as_object().unwrap();
        assert!((map["height"].as_f64().unwrap() - 30.75).abs() < 1e-6);
        assert_eq!(map["age"].as_u64(), Some(25));
    }

    #[test]
    fn test_property_table_vec3_property() {
        let gltf_json = json!({
            "extensions": {
                "EXT_structural_metadata": {
                    "schema": {
                        "classes": {
                            "building": {
                                "properties": {
                                    "color": {
                                        "type": "VEC3",
                                        "componentType": "FLOAT32"
                                    }
                                }
                            }
                        }
                    },
                    "propertyTables": [{
                        "class": "building",
                        "count": 2,
                        "properties": {
                            "color": { "values": 0 }
                        }
                    }]
                }
            },
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 24 }
            ]
        });

        let mut bin = Vec::new();
        bin.extend_from_slice(&1.0f32.to_le_bytes());
        bin.extend_from_slice(&0.0f32.to_le_bytes());
        bin.extend_from_slice(&0.0f32.to_le_bytes());
        bin.extend_from_slice(&0.0f32.to_le_bytes());
        bin.extend_from_slice(&1.0f32.to_le_bytes());
        bin.extend_from_slice(&0.0f32.to_le_bytes());

        let parser = make_parser_with_binary(gltf_json, &bin);
        let table = parser.property_table(0, None).unwrap();
        let props: Value = table.get_properties(1, &bin).unwrap();
        let color = props.as_object().unwrap()["color"].as_array().unwrap();
        assert_eq!(color.len(), 3);
        assert!((color[0].as_f64().unwrap()).abs() < 1e-6);
        assert!((color[1].as_f64().unwrap() - 1.0).abs() < 1e-6);
        assert!((color[2].as_f64().unwrap()).abs() < 1e-6);
    }

    #[test]
    fn test_property_table_multiple_classes() {
        let gltf_json = json!({
            "extensions": {
                "EXT_structural_metadata": {
                    "schema": {
                        "classes": {
                            "tree": {
                                "properties": {
                                    "height": { "type": "SCALAR", "componentType": "FLOAT32" }
                                }
                            },
                            "building": {
                                "properties": {
                                    "floors": { "type": "SCALAR", "componentType": "UINT8" }
                                }
                            }
                        }
                    },
                    "propertyTables": [
                        {
                            "class": "tree",
                            "count": 1,
                            "properties": {
                                "height": { "values": 0 }
                            }
                        },
                        {
                            "class": "building",
                            "count": 1,
                            "properties": {
                                "floors": { "values": 1 }
                            }
                        }
                    ]
                }
            },
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 4 },
                { "byteOffset": 4, "byteLength": 1 }
            ]
        });

        let mut bin = Vec::new();
        bin.extend_from_slice(&25.0f32.to_le_bytes());
        bin.push(3u8);

        let parser = make_parser_with_binary(gltf_json, &bin);

        let tree_table = parser.property_table(0, None).unwrap();
        let tree_props: Value = tree_table.get_properties(0, &bin).unwrap();
        assert!((tree_props["height"].as_f64().unwrap() - 25.0).abs() < 1e-6);

        let building_table = parser.property_table(1, None).unwrap();
        let bld_props: Value = building_table.get_properties(0, &bin).unwrap();
        assert_eq!(bld_props["floors"].as_u64(), Some(3));
    }

    #[test]
    fn test_property_table_no_binary() {
        let parser = make_parser_from_json(make_tree_survey_gltf_json());
        let table = parser.property_table(0, None).unwrap();

        assert_eq!(table.count, 3);
        let height = table.properties.get("height").unwrap();
        assert!(height.values_range.is_empty());
    }

    #[test]
    fn test_property_table_invalid_index() {
        let parser = make_parser_from_json(make_tree_survey_gltf_json());
        assert!(parser.property_table(99, None).is_none());
    }

    #[test]
    fn test_property_table_no_metadata() {
        let parser = make_parser_from_json(json!({}));
        assert!(parser.property_table(0, None).is_none());
    }

    #[test]
    fn test_property_table_defaults_without_schema() {
        let gltf_json = json!({
            "extensions": {
                "EXT_structural_metadata": {
                    "propertyTables": [{
                        "count": 2,
                        "properties": {
                            "value": { "values": 0 }
                        }
                    }]
                }
            },
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 8 }
            ]
        });

        let mut bin = Vec::new();
        bin.extend_from_slice(&42u32.to_le_bytes());
        bin.extend_from_slice(&99u32.to_le_bytes());

        let parser = make_parser_with_binary(gltf_json, &bin);
        let table = parser.property_table(0, None).unwrap();
        let col = table.properties.get("value").unwrap();
        assert_eq!(col.component_type, "FLOAT32");
        assert_eq!(col.element_type, "SCALAR");
    }

    #[test]
    fn test_property_table_tileset_level_schema() {
        let gltf_json = json!({
            "extensions": {
                "EXT_structural_metadata": {
                    "propertyTables": [{
                        "class": "building",
                        "count": 2,
                        "properties": {
                            "height": { "values": 0 }
                        }
                    }]
                }
            },
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 8 }
            ]
        });

        let tileset_schema = json!({
            "id": "BuildingSchema",
            "classes": {
                "building": {
                    "properties": {
                        "height": {
                            "type": "SCALAR",
                            "componentType": "FLOAT32"
                        }
                    }
                }
            }
        });

        let mut bin = Vec::new();
        bin.extend_from_slice(&10.5f32.to_le_bytes());
        bin.extend_from_slice(&20.0f32.to_le_bytes());

        let parser = make_parser_with_binary(gltf_json, &bin);
        let table = parser.property_table(0, Some(&tileset_schema)).unwrap();
        let col = table.properties.get("height").unwrap();
        assert_eq!(col.component_type, "FLOAT32");
        assert_eq!(col.element_type, "SCALAR");

        let props: Value = table.get_properties(0, &bin).unwrap();
        assert!((props["height"].as_f64().unwrap() - 10.5).abs() < 1e-6);
    }

    /// A `building` class whose `year` has a `default` and whose `note` has
    /// none, and a table of two rows that gives only `height`.
    fn table_omitting_class_properties(schema: Option<Value>) -> Value {
        let mut metadata = json!({
            "propertyTables": [{
                "class": "building",
                "count": 2,
                "properties": { "height": { "values": 0 } }
            }]
        });
        if let Some(schema) = schema {
            metadata["schema"] = schema;
        }
        json!({
            "extensions": { "EXT_structural_metadata": metadata },
            "bufferViews": [{ "byteOffset": 0, "byteLength": 8 }]
        })
    }

    /// `height` has a `default` too, which its column in the table overrides.
    fn building_schema_with_defaults() -> Value {
        json!({
            "classes": {
                "building": {
                    "properties": {
                        "height": { "type": "SCALAR", "componentType": "FLOAT32", "default": -1.0 },
                        "year": { "type": "STRING", "required": false, "default": "2022" },
                        "note": { "type": "STRING" }
                    }
                }
            }
        })
    }

    fn assert_omitted_properties_resolve_to_default(table: &PropertyTableData, bin: &[u8]) {
        for (row, height) in [10.5, 20.0].into_iter().enumerate() {
            let props: Value = table.get_properties(row, bin).unwrap();
            assert_eq!(props["height"].as_f64(), Some(height), "row {row}: {props}");
            assert_eq!(props["year"], "2022", "row {row}: {props}");
            assert!(props.get("note").is_none(), "row {row}: {props}");
        }
        let keys = ["year".to_owned(), "note".to_owned()];
        let columns = table.filtered_columns(&keys, bin);
        let values = table.get_filtered_properties::<Value>(1, &columns).unwrap();
        assert_eq!(values, vec![Some(json!("2022")), None]);
    }

    // standard: 3D Metadata "Required Properties, No Data Values, and Default Values"
    // ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification/Metadata#required-properties-no-data-values-and-default-values
    // standard: EXT_structural_metadata "Property Tables"
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_structural_metadata/extensions/2.0/Vendor/EXT_structural_metadata#property-tables
    /// A class property the table omits is `noData` in every row, so it reads
    /// as its `default`, and stays absent without one.
    #[test]
    fn omitted_class_property_reads_as_its_default() {
        let bin = [10.5f32.to_le_bytes(), 20.0f32.to_le_bytes()].concat();

        let parser = make_parser_with_binary(
            table_omitting_class_properties(Some(building_schema_with_defaults())),
            &bin,
        );
        let table = parser.property_table(0, None).unwrap();
        assert_omitted_properties_resolve_to_default(&table, &bin);

        let parser = make_parser_with_binary(table_omitting_class_properties(None), &bin);
        let tileset_schema = building_schema_with_defaults();
        let table = parser.property_table(0, Some(&tileset_schema)).unwrap();
        assert_omitted_properties_resolve_to_default(&table, &bin);
    }

    /// The fixture of [`table_omitting_class_properties`] with no `properties`
    /// in its table.
    fn table_without_properties(schema: Option<Value>) -> Value {
        let mut gltf = table_omitting_class_properties(schema);
        let table = &mut gltf["extensions"]["EXT_structural_metadata"]["propertyTables"][0];
        table.as_object_mut().unwrap().remove("properties");
        gltf
    }

    // standard: EXT_structural_metadata "Property Tables" (`properties` is
    // optional: propertyTable.schema.json requires only `class` and `count`)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_structural_metadata/extensions/2.0/Vendor/EXT_structural_metadata#property-tables
    // standard: 3D Metadata "Required Properties, No Data Values, and Default Values"
    // ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification/Metadata#required-properties-no-data-values-and-default-values
    /// A table without `properties` omits every class property, so each row
    /// reads the class defaults.
    #[test]
    fn table_without_properties_reads_the_class_defaults() {
        let parser = make_parser_from_json(table_without_properties(Some(
            building_schema_with_defaults(),
        )));
        let in_gltf = parser.property_table(0, None).unwrap();
        let parser = make_parser_from_json(table_without_properties(None));
        let tileset_schema = building_schema_with_defaults();
        let in_tileset = parser.property_table(0, Some(&tileset_schema)).unwrap();

        let keys = ["year".to_owned(), "note".to_owned()];
        for table in [in_gltf, in_tileset] {
            for row in 0..2 {
                let props: Value = table.get_properties(row, &[]).unwrap();
                assert_eq!(
                    props,
                    json!({ "height": -1.0, "year": "2022" }),
                    "row {row}"
                );
            }
            let columns = table.filtered_columns(&keys, &[]);
            let values = table.get_filtered_properties::<Value>(1, &columns).unwrap();
            assert_eq!(values, vec![Some(json!("2022")), None]);
        }
    }

    // standard: EXT_structural_metadata "Property Tables" (`properties` is
    // optional: propertyTable.schema.json requires only `class` and `count`)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_structural_metadata/extensions/2.0/Vendor/EXT_structural_metadata#property-tables
    /// A table without `properties` whose class has no `default` keeps its
    /// rows, each with no properties.
    #[test]
    fn table_without_properties_or_class_defaults_reads_empty_rows() {
        let schema = json!({
            "classes": { "building": { "properties": { "note": { "type": "STRING" } } } }
        });
        let parser = make_parser_from_json(table_without_properties(Some(schema)));
        let table = parser.property_table(0, None).unwrap();
        assert_eq!(table.count, 2);
        for row in 0..2 {
            let props: Value = table.get_properties(row, &[]).unwrap();
            assert_eq!(props, json!({}), "row {row}");
        }
    }

    // =========================================================================
    // GlbSchemaParser::new (GLB parsing)
    // =========================================================================

    fn make_glb(json_bytes: &[u8], bin_bytes: &[u8]) -> Vec<u8> {
        let json_padded_len = (json_bytes.len() + 3) & !3;
        let bin_padded_len = (bin_bytes.len() + 3) & !3;
        let total_len = 12 + 8 + json_padded_len + 8 + bin_padded_len;
        let mut glb = Vec::with_capacity(total_len);

        glb.extend_from_slice(b"glTF");
        glb.extend_from_slice(&2u32.to_le_bytes());
        glb.extend_from_slice(&(total_len as u32).to_le_bytes());

        glb.extend_from_slice(&(json_padded_len as u32).to_le_bytes());
        glb.extend_from_slice(&0x4E4F534Au32.to_le_bytes());
        glb.extend_from_slice(json_bytes);
        glb.resize(12 + 8 + json_padded_len, 0x20);

        glb.extend_from_slice(&(bin_padded_len as u32).to_le_bytes());
        glb.extend_from_slice(&0x004E4942u32.to_le_bytes());
        glb.extend_from_slice(bin_bytes);
        glb.resize(total_len, 0x00);

        glb
    }

    #[test]
    fn test_new_basic() {
        let json_str = r#"{"asset":{"version":"2.0"}}"#;
        let glb = make_glb(json_str.as_bytes(), &[0u8; 4]);

        let parser = GlbSchemaParser::new(&glb).unwrap();
        assert_eq!(parser.json["asset"]["version"], "2.0");
    }

    #[test]
    fn test_new_with_extensions() {
        let json_str = serde_json::to_string(&json!({
            "asset": { "version": "2.0" },
            "extensionsUsed": ["EXT_mesh_features", "EXT_structural_metadata"],
            "meshes": [{
                "primitives": [{
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{ "featureCount": 5, "propertyTable": 0 }]
                        }
                    }
                }]
            }]
        }))
        .unwrap();
        let glb = make_glb(json_str.as_bytes(), &[0u8; 4]);

        let parser = GlbSchemaParser::new(&glb).unwrap();
        let ext_used = parser.json["extensionsUsed"].as_array().unwrap();
        assert_eq!(ext_used.len(), 2);
        assert_eq!(parser.feature_count(), 5);
    }

    #[test]
    fn test_new_too_short() {
        assert!(GlbSchemaParser::new(&[0u8; 10]).is_none());
    }

    #[test]
    fn test_new_binary_chunk() {
        let bin_data = vec![1u8, 2, 3, 4, 5, 6, 7, 8];
        let glb = make_glb(b"{}", &bin_data);

        let parser = GlbSchemaParser::new(&glb).unwrap();
        let binary = parser.binary.unwrap();
        assert_eq!(&binary[..8], &[1, 2, 3, 4, 5, 6, 7, 8]);
    }

    #[test]
    fn test_new_no_binary_chunk() {
        let json_bytes = b"{}";
        let json_padded_len = 4;
        let total_len = 12 + 8 + json_padded_len;
        let mut glb = Vec::with_capacity(total_len);
        glb.extend_from_slice(b"glTF");
        glb.extend_from_slice(&2u32.to_le_bytes());
        glb.extend_from_slice(&(total_len as u32).to_le_bytes());
        glb.extend_from_slice(&(json_padded_len as u32).to_le_bytes());
        glb.extend_from_slice(&0x4E4F534Au32.to_le_bytes());
        glb.extend_from_slice(json_bytes);
        glb.resize(total_len, 0x20);

        let parser = GlbSchemaParser::new(&glb).unwrap();
        assert!(parser.binary.is_none());
    }

    // =========================================================================
    // Integration: end-to-end GLB → extract pipeline
    // =========================================================================

    #[test]
    fn test_end_to_end_glb_to_property_extraction() {
        let mut bin = Vec::new();
        bin.extend_from_slice(&10.5f32.to_le_bytes());
        bin.extend_from_slice(&20.0f32.to_le_bytes());
        bin.extend_from_slice(&30.75f32.to_le_bytes());
        bin.extend_from_slice(&5u32.to_le_bytes());
        bin.extend_from_slice(&12u32.to_le_bytes());
        bin.extend_from_slice(&25u32.to_le_bytes());

        let gltf_json_value = json!({
            "asset": { "version": "2.0" },
            "extensionsUsed": ["EXT_mesh_features", "EXT_structural_metadata"],
            "extensions": {
                "EXT_structural_metadata": {
                    "schema": {
                        "id": "TreeMetadata",
                        "classes": {
                            "tree": {
                                "properties": {
                                    "height": { "type": "SCALAR", "componentType": "FLOAT32" },
                                    "age": { "type": "SCALAR", "componentType": "UINT32" }
                                }
                            }
                        }
                    },
                    "propertyTables": [{
                        "name": "tree_survey",
                        "class": "tree",
                        "count": 3,
                        "properties": {
                            "height": { "values": 0 },
                            "age": { "values": 1 }
                        }
                    }]
                }
            },
            "meshes": [{
                "primitives": [{
                    "attributes": { "POSITION": 2 },
                    "extensions": {
                        "EXT_mesh_features": {
                            "featureIds": [{
                                "featureCount": 3,
                                "attribute": 0,
                                "propertyTable": 0
                            }]
                        }
                    }
                }]
            }],
            "bufferViews": [
                { "byteOffset": 0, "byteLength": 12 },
                { "byteOffset": 12, "byteLength": 12 }
            ]
        });

        let json_bytes = serde_json::to_vec(&gltf_json_value).unwrap();
        let glb = make_glb(&json_bytes, &bin);

        let parser = GlbSchemaParser::new(&glb).unwrap();

        assert_eq!(parser.feature_count(), 3);
        assert_eq!(parser.property_table_index(), Some(0));

        let table = parser.property_table(0, None).unwrap();
        assert_eq!(table.count, 3);

        let binary = parser.binary.unwrap();
        let props: Value = table.get_properties(1, binary).unwrap();
        let map = props.as_object().unwrap();
        assert!((map["height"].as_f64().unwrap() - 20.0).abs() < 1e-6);
        assert_eq!(map["age"].as_u64(), Some(12));
    }

    // =========================================================================
    // feature_id_sets / primary_first
    // =========================================================================

    /// A building set over a finer, unlabeled part set, then a texture set in
    /// a second primitive that also redeclares "building" with more features.
    fn labeled_sets_gltf() -> Value {
        json!({
            "meshes": [{
                "primitives": [
                    {
                        "extensions": {
                            "EXT_mesh_features": {
                                "featureIds": [
                                    { "featureCount": 2, "attribute": 0, "propertyTable": 0, "label": "building", "nullFeatureId": 9 },
                                    { "featureCount": 5, "attribute": 1, "propertyTable": 1 }
                                ]
                            }
                        }
                    },
                    {
                        "extensions": {
                            "EXT_mesh_features": {
                                "featureIds": [
                                    { "featureCount": 3, "attribute": 0, "propertyTable": 0, "label": "building" },
                                    { "featureCount": 4, "texture": { "index": 0 }, "label": "facade" }
                                ]
                            }
                        }
                    }
                ]
            }]
        })
    }

    // standard: EXT_mesh_features "Feature ID" (label)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features#feature-id
    #[test]
    fn feature_id_sets_are_named_by_label_or_by_their_index_and_unified_across_primitives() {
        let parser = make_parser_from_json(labeled_sets_gltf());
        let sets = parser.feature_id_sets(&FeatureIdLabels::All);
        assert_eq!(
            sets,
            vec![
                FeatureIdSet {
                    label: "building".into(),
                    texture: false,
                    feature_count: 3,
                    property_table: Some(0),
                    null_feature_id: Some(9),
                },
                FeatureIdSet {
                    label: "featureId_1".into(),
                    texture: false,
                    feature_count: 5,
                    property_table: Some(1),
                    null_feature_id: None,
                },
                FeatureIdSet {
                    label: "facade".into(),
                    texture: true,
                    feature_count: 4,
                    property_table: None,
                    null_feature_id: None,
                },
            ]
        );
    }

    /// A label names the set of the table its first declaration indexes; a
    /// primitive whose set of that label indexes another table does not use
    /// it, so its feature count does not count.
    #[test]
    fn a_label_counts_only_the_declarations_of_its_first_table() {
        let parser = make_parser_from_json(json!({
            "meshes": [{
                "primitives": [
                    { "extensions": { "EXT_mesh_features": { "featureIds": [
                        { "featureCount": 2, "attribute": 0, "propertyTable": 0 }
                    ] } } },
                    { "extensions": { "EXT_mesh_features": { "featureIds": [
                        { "featureCount": 9, "attribute": 0, "propertyTable": 1 }
                    ] } } }
                ]
            }]
        }));
        let sets = parser.feature_id_sets(&FeatureIdLabels::All);
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].property_table, Some(0));
        assert_eq!(sets[0].feature_count, 2);
    }

    #[test]
    fn feature_id_sets_keep_only_the_given_labels() {
        let parser = make_parser_from_json(labeled_sets_gltf());
        let labels = FeatureIdLabels::Labels(vec!["featureId_1".into(), "missing".into()]);
        let sets = parser.feature_id_sets(&labels);
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].label, "featureId_1");
    }

    /// As CesiumJS, a set has at most as many features as its table has rows.
    #[test]
    fn feature_id_set_count_is_capped_by_its_property_table() {
        let mut gltf = labeled_sets_gltf();
        gltf["extensions"] = json!({
            "EXT_structural_metadata": { "propertyTables": [{ "class": "c", "count": 1 }] }
        });
        let parser = make_parser_from_json(gltf);
        let sets = parser.feature_id_sets(&FeatureIdLabels::Labels(vec!["building".into()]));
        assert_eq!(sets[0].feature_count, 1);
    }

    fn set(label: &str, feature_count: u32) -> FeatureIdSet {
        FeatureIdSet {
            label: label.into(),
            texture: false,
            feature_count,
            property_table: None,
            null_feature_id: None,
        }
    }

    fn labels(sets: &[FeatureIdSet]) -> Vec<&str> {
        sets.iter().map(|s| s.label.as_str()).collect()
    }

    #[test]
    fn primary_first_moves_the_finest_set_to_the_front_keeping_the_rest_in_order() {
        let mut sets = vec![set("a", 2), set("b", 3), set("c", 9), set("d", 1)];
        primary_first(&mut sets);
        assert_eq!(labels(&sets), ["c", "a", "b", "d"]);
    }

    #[test]
    fn primary_first_breaks_ties_by_declaration_order() {
        let mut sets = vec![set("a", 2), set("b", 5), set("c", 5)];
        primary_first(&mut sets);
        assert_eq!(labels(&sets), ["b", "a", "c"]);

        let mut none: Vec<FeatureIdSet> = Vec::new();
        primary_first(&mut none);
        assert!(none.is_empty());
    }
}
