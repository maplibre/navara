//! Decoding of the numbers of 3D Tiles metadata, whose bytes are in a
//! property table of a glTF or of an implicit tiling subtree.
//! standard: 3D Tiles 1.1 §3D Metadata, Binary Table Format

/// `offset + scale * normalize(raw)` for one component, per 3D Tiles 1.1.
/// `normalized_type` is the component type of a `normalized` property.
pub fn transform_component(
    raw: f64,
    normalized_type: Option<&str>,
    offset: Option<f64>,
    scale: Option<f64>,
) -> f64 {
    let value = normalized_type.map_or(raw, |ct| normalize_value(raw, ct));
    offset.unwrap_or(0.0) + scale.unwrap_or(1.0) * value
}

/// Encode a single scalar JSON value to little-endian bytes matching the given component type;
/// `None` when the type cannot hold it.
fn encode_scalar_no_data(value: &serde_json::Value, component_type: &str) -> Option<Vec<u8>> {
    macro_rules! integer {
        ($type:ty) => {
            <$type>::try_from(integer(value)?)
                .ok()?
                .to_le_bytes()
                .to_vec()
        };
    }
    Some(match component_type {
        "INT8" => integer!(i8),
        "UINT8" => integer!(u8),
        "INT16" => integer!(i16),
        "UINT16" => integer!(u16),
        "INT32" => integer!(i32),
        "UINT32" => integer!(u32),
        "INT64" => integer!(i64),
        "UINT64" => integer!(u64),
        "FLOAT32" => (value.as_f64()? as f32).to_le_bytes().to_vec(),
        "FLOAT64" => value.as_f64()?.to_le_bytes().to_vec(),
        _ => return None,
    })
}

/// The integer a JSON number is, also one written with a fraction (`255.0`).
fn integer(value: &serde_json::Value) -> Option<i128> {
    value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from))
        .or_else(|| {
            let v = value.as_f64()?;
            (v.fract() == 0.).then_some(v as i128)
        })
}

/// Encode a JSON `noData` value to little-endian bytes matching the given component type.
///
/// Supports both scalar values (for SCALAR element type) and array values
/// (for VEC2/VEC3/VEC4/MAT2/MAT3/MAT4 element types). For arrays, each
/// element is encoded as a scalar component and concatenated.
pub fn encode_no_data(no_data: &serde_json::Value, component_type: &str) -> Option<Vec<u8>> {
    if let Some(arr) = no_data.as_array() {
        let mut bytes = Vec::new();
        for elem in arr {
            bytes.extend(encode_scalar_no_data(elem, component_type)?);
        }
        if bytes.is_empty() { None } else { Some(bytes) }
    } else {
        encode_scalar_no_data(no_data, component_type)
    }
}

/// Returns the byte size of a single component for the given 3D Tiles 1.1 component type.
pub fn component_size(component_type: &str) -> usize {
    match component_type {
        "INT8" | "UINT8" => 1,
        "INT16" | "UINT16" => 2,
        "INT32" | "UINT32" | "FLOAT32" => 4,
        "INT64" | "UINT64" | "FLOAT64" => 8,
        _ => 0,
    }
}

/// Read a single scalar value as f64 from binary data at the given byte offset.
pub fn read_raw_f64_at(bytes: &[u8], offset: usize, component_type: &str) -> Option<f64> {
    match component_type {
        "INT8" => bytes.get(offset).map(|&b| (b as i8) as f64),
        "UINT8" => bytes.get(offset).map(|&b| b as f64),
        "INT16" => bytes
            .get(offset..offset + 2)
            .map(|b| i16::from_le_bytes([b[0], b[1]]) as f64),
        "UINT16" => bytes
            .get(offset..offset + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]) as f64),
        "INT32" => bytes
            .get(offset..offset + 4)
            .map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64),
        "UINT32" => bytes
            .get(offset..offset + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64),
        "INT64" => bytes
            .get(offset..offset + 8)
            .map(|b| i64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f64),
        "UINT64" => bytes
            .get(offset..offset + 8)
            .map(|b| u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f64),
        "FLOAT32" => bytes
            .get(offset..offset + 4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64),
        "FLOAT64" => bytes
            .get(offset..offset + 8)
            .map(|b| f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])),
        _ => None,
    }
}

/// Normalize an integer value per 3D Tiles 1.1 spec.
/// Unsigned: value / maxUint, Signed: max(value / maxInt, -1.0)
fn normalize_value(raw: f64, component_type: &str) -> f64 {
    match component_type {
        "UINT8" => raw / 255.0,
        "UINT16" => raw / 65535.0,
        "UINT32" => raw / 4294967295.0,
        "UINT64" => raw / u64::MAX as f64,
        "INT8" => (raw / 127.0).max(-1.0),
        "INT16" => (raw / 32767.0).max(-1.0),
        "INT32" => (raw / 2147483647.0).max(-1.0),
        "INT64" => (raw / i64::MAX as f64).max(-1.0),
        // FLOAT types: no normalization needed
        _ => raw,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// JSON has one number type, so `255.0` is the integer 255.
    /// standard: RFC 8259 §6
    #[test]
    fn it_should_encode_integers_of_a_no_data_value() {
        for value in [json!(255), json!(255.0), json!(2.55e2)] {
            assert_eq!(encode_no_data(&value, "UINT8"), Some(vec![255]), "{value}");
        }
        assert_eq!(
            encode_no_data(&json!([-1.0, 2]), "INT8"),
            Some(vec![255, 2])
        );
        let max = json!(u64::MAX);
        assert_eq!(encode_no_data(&max, "UINT64"), Some(vec![255; 8]));
    }

    #[test]
    fn it_should_encode_no_value_the_type_cannot_hold() {
        for value in [json!(256), json!(-1), json!(1.5), json!(1e300), json!("1")] {
            assert_eq!(encode_no_data(&value, "UINT8"), None, "{value}");
        }
    }
}
