//! Reading and writing a whole GLB: its JSON chunk and its BIN chunk.

use serde_json::Value;

const MAGIC: &[u8; 4] = b"glTF";
const CHUNK_JSON: u32 = 0x4e4f_534a;
const CHUNK_BIN: u32 = 0x004e_4942;

fn u32_at(bytes: &[u8], at: usize) -> Option<u32> {
    let word = bytes.get(at..at + 4)?;
    Some(u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
}

/// The JSON and the BIN chunk (empty when the file has none) of a glTF 2.0
/// GLB file.
pub fn read_glb(bytes: &[u8]) -> Result<(Value, &[u8]), String> {
    if bytes.len() < 20 || &bytes[..4] != MAGIC {
        return Err("not a GLB file".into());
    }
    if u32_at(bytes, 4) != Some(2) {
        return Err("only glTF 2.0 is read".into());
    }
    let mut json = None;
    let mut bin: &[u8] = &[];
    let mut at = 12;
    while let (Some(length), Some(kind)) = (u32_at(bytes, at), u32_at(bytes, at + 4)) {
        let start = at + 8;
        let data = bytes
            .get(start..start + length as usize)
            .ok_or("a GLB chunk runs past the end of the file")?;
        match kind {
            CHUNK_JSON => {
                json = Some(serde_json::from_slice(data).map_err(|e| format!("GLB JSON: {e}"))?)
            }
            CHUNK_BIN => bin = data,
            _ => {}
        }
        at = start + length as usize;
    }
    Ok((json.ok_or("GLB has no JSON chunk")?, bin))
}

const fn pad4(n: usize) -> usize {
    (4 - n % 4) % 4
}

/// A GLB file of `json` and, when not empty, `bin` as its BIN chunk.
pub fn write_glb(json: &Value, bin: &[u8]) -> Vec<u8> {
    let text = json.to_string().into_bytes();
    let json_length = text.len() + pad4(text.len());
    let bin_length = bin.len() + pad4(bin.len());
    let total = 12 + 8 + json_length + if bin_length > 0 { 8 + bin_length } else { 0 };
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(json_length as u32).to_le_bytes());
    out.extend_from_slice(&CHUNK_JSON.to_le_bytes());
    out.extend_from_slice(&text);
    out.resize(20 + json_length, b' ');
    if bin_length > 0 {
        out.extend_from_slice(&(bin_length as u32).to_le_bytes());
        out.extend_from_slice(&CHUNK_BIN.to_le_bytes());
        out.extend_from_slice(bin);
        out.resize(total, 0);
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_written_glb_reads_back() {
        let json = json!({ "asset": { "version": "2.0" } });
        let bytes = write_glb(&json, &[1, 2, 3]);
        assert_eq!(bytes.len() % 4, 0);
        let (read, bin) = read_glb(&bytes).unwrap();
        assert_eq!(read, json);
        assert_eq!(bin, &[1, 2, 3, 0], "the BIN chunk is padded to 4 bytes");

        let bytes = write_glb(&json, &[]);
        assert!(read_glb(&bytes).unwrap().1.is_empty());
    }

    #[test]
    fn other_files_are_refused() {
        assert_eq!(
            read_glb(b"not a glb at all....").unwrap_err(),
            "not a GLB file"
        );
        let mut bytes = write_glb(&json!({}), &[]);
        bytes.truncate(bytes.len() - 1);
        assert!(read_glb(&bytes).is_err());
    }
}
