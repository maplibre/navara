//! Implicit tiling: tile coordinates and subtree availability.
//! standard: 3D Tiles 1.1 §Implicit Tiling
//! ref: https://github.com/CesiumGS/3d-tiles/blob/b4eedf8fa441beb7360d25d30903a6672cff5f1e/specification/ImplicitTiling/README.adoc

use std::{collections::HashMap, fmt};

use serde::Deserialize;
use serde_json::Value;

use crate::tileset::SubdivisionScheme;

impl SubdivisionScheme {
    /// The number of children of a tile.
    pub fn branching_factor(self) -> u32 {
        match self {
            Self::Quadtree => 4,
            Self::Octree => 8,
        }
    }

    fn bits_per_level(self) -> u32 {
        match self {
            Self::Quadtree => 2,
            Self::Octree => 3,
        }
    }
}

/// The coordinates of a tile in an implicit tree, `z` 0 in a quadtree.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TileCoords {
    pub level: u32,
    pub x: u32,
    pub y: u32,
    pub z: u32,
}

impl TileCoords {
    pub const ROOT: Self = Self {
        level: 0,
        x: 0,
        y: 0,
        z: 0,
    };

    /// The child at `index`, its x in bit 0, y in bit 1 and z in bit 2.
    pub fn child(self, index: u32) -> Self {
        Self {
            level: self.level + 1,
            x: 2 * self.x + (index & 1),
            y: 2 * self.y + ((index >> 1) & 1),
            z: 2 * self.z + ((index >> 2) & 1),
        }
    }

    /// The coordinates relative to the ancestor `levels` above.
    fn offset_from_ancestor(self, levels: u32) -> Self {
        let mask = (1u32 << levels) - 1;
        Self {
            level: levels,
            x: self.x & mask,
            y: self.y & mask,
            z: self.z & mask,
        }
    }

    /// The index of the tile within its level in Morton order: the bits of
    /// x, y and, in an octree, z interleaved.
    pub fn morton_index(self, scheme: SubdivisionScheme) -> u64 {
        let mut index = 0u64;
        for bit in 0..self.level {
            let (x, y, z) = (
                u64::from((self.x >> bit) & 1),
                u64::from((self.y >> bit) & 1),
                u64::from((self.z >> bit) & 1),
            );
            index |= match scheme {
                SubdivisionScheme::Quadtree => (x | (y << 1)) << (2 * bit),
                SubdivisionScheme::Octree => (x | (y << 1) | (z << 2)) << (3 * bit),
            };
        }
        index
    }

    /// Substitutes `{level}`, `{x}`, `{y}` and `{z}` in a template URI.
    pub fn expand(self, template: &str) -> String {
        template
            .replace("{level}", &self.level.to_string())
            .replace("{x}", &self.x.to_string())
            .replace("{y}", &self.y.to_string())
            .replace("{z}", &self.z.to_string())
    }
}

/// Which elements of a bitstream are available.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Availability {
    Constant(bool),
    /// One bit per element, the first in the lowest bit of the first byte.
    Bitstream(Box<[u8]>),
}

impl Availability {
    pub fn get(&self, index: u64) -> bool {
        match self {
            Self::Constant(available) => *available,
            Self::Bitstream(bits) => usize::try_from(index / 8)
                .ok()
                .and_then(|byte| bits.get(byte))
                .is_some_and(|byte| (byte >> (index % 8)) & 1 == 1),
        }
    }
}

/// The availability of the tiles, contents and child subtrees of one
/// subtree. Metadata is not read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Subtree {
    pub tiles: Availability,
    /// One per content of the implicit root tile.
    pub contents: Vec<Availability>,
    pub child_subtrees: Availability,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SubtreeError(String);

impl fmt::Display for SubtreeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid subtree: {}", self.0)
    }
}

impl std::error::Error for SubtreeError {}

fn error(message: impl Into<String>) -> SubtreeError {
    SubtreeError(message.into())
}

const MAGIC: &[u8; 4] = b"subt";
const HEADER_LENGTH: usize = 24;
/// Subtrees deeper than this have bitstreams too long to address.
const MAX_SUBTREE_LEVELS: u32 = 20;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubtreeJson {
    #[serde(default)]
    buffers: Vec<BufferJson>,
    #[serde(default)]
    buffer_views: Vec<BufferViewJson>,
    tile_availability: AvailabilityJson,
    /// An array in 3D Tiles 1.1, one object in `3DTILES_implicit_tiling`.
    content_availability: Option<ContentAvailabilityJson>,
    child_subtree_availability: AvailabilityJson,
    extensions: Option<HashMap<String, Value>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ContentAvailabilityJson {
    Many(Vec<AvailabilityJson>),
    One(AvailabilityJson),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BufferJson {
    uri: Option<String>,
    byte_length: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BufferViewJson {
    buffer: usize,
    #[serde(default)]
    byte_offset: u64,
    byte_length: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AvailabilityJson {
    /// `bufferView` in `3DTILES_implicit_tiling`.
    #[serde(alias = "bufferView")]
    bitstream: Option<usize>,
    constant: Option<u8>,
}

impl Subtree {
    /// Parses a subtree in the binary format (magic `subt`) or JSON, whose
    /// buffers are all in its binary chunk: the frontend embeds external
    /// ones (`packSubtree`).
    ///
    /// `content_count` is the number of contents of the implicit root
    /// tile; without `contentAvailability` none is available.
    pub fn parse(
        bytes: &[u8],
        scheme: SubdivisionScheme,
        subtree_levels: u32,
        content_count: usize,
    ) -> Result<Self, SubtreeError> {
        if subtree_levels == 0 || subtree_levels > MAX_SUBTREE_LEVELS {
            return Err(error(format!("subtreeLevels {subtree_levels}")));
        }
        let (json, binary) = if bytes.starts_with(MAGIC) {
            split_chunks(bytes)?
        } else {
            (bytes, &[][..])
        };
        let json: SubtreeJson =
            serde_json::from_slice(json).map_err(|e| error(format!("JSON: {e}")))?;

        let buffers = json
            .buffers
            .iter()
            .enumerate()
            .map(|(i, buffer)| {
                if buffer.uri.is_some() {
                    return Err(error(format!("buffer {i} is external")));
                }
                // Only the first buffer may be the binary chunk.
                if i > 0 {
                    return Err(error(format!("buffer {i} has no uri")));
                }
                usize::try_from(buffer.byte_length)
                    .ok()
                    .and_then(|length| binary.get(..length))
                    .ok_or_else(|| error("the binary chunk is shorter than its buffer"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let view = |index: usize| -> Result<&[u8], SubtreeError> {
            let view = json
                .buffer_views
                .get(index)
                .ok_or_else(|| error(format!("no buffer view {index}")))?;
            let buffer = buffers
                .get(view.buffer)
                .ok_or_else(|| error(format!("no buffer {}", view.buffer)))?;
            let start = usize::try_from(view.byte_offset).ok();
            let end = start.zip(usize::try_from(view.byte_length).ok());
            end.and_then(|(start, length)| buffer.get(start..start.checked_add(length)?))
                .ok_or_else(|| error(format!("buffer view {index} is out of its buffer")))
        };

        let branching = u64::from(scheme.branching_factor());
        let tile_bits = (branching.pow(subtree_levels) - 1) / (branching - 1);
        let child_subtree_bits = branching.pow(subtree_levels);
        let availability =
            |json: &AvailabilityJson, bits: u64, name: &str| -> Result<_, SubtreeError> {
                match (json.constant, json.bitstream) {
                    (Some(constant), _) => Ok(Availability::Constant(constant != 0)),
                    (None, Some(index)) => {
                        let bytes = view(index)?;
                        if (bytes.len() as u64) < bits.div_ceil(8) {
                            return Err(error(format!("{name} is shorter than {bits} bits")));
                        }
                        Ok(Availability::Bitstream(bytes.into()))
                    }
                    (None, None) => Err(error(format!("{name} has no bitstream or constant"))),
                }
            };

        let tiles = availability(&json.tile_availability, tile_bits, "tileAvailability")?;
        let child_subtrees = availability(
            &json.child_subtree_availability,
            child_subtree_bits,
            "childSubtreeAvailability",
        )?;
        let content_jsons = match json.content_availability {
            Some(ContentAvailabilityJson::Many(many)) => many,
            Some(ContentAvailabilityJson::One(one)) => vec![one],
            None => vec![],
        };
        let mut contents = content_jsons
            .iter()
            .map(|json| availability(json, tile_bits, "contentAvailability"))
            .collect::<Result<Vec<_>, _>>()?;
        // `3DTILES_multiple_contents` of 1.0 is not read: its contents are
        // not either.
        let _ = json.extensions;
        contents.resize(content_count, Availability::Constant(false));
        Ok(Self {
            tiles,
            contents,
            child_subtrees,
        })
    }

    /// Whether the tile at `coords` exists, given the coordinates of the
    /// subtree's root.
    pub fn tile_available(
        &self,
        scheme: SubdivisionScheme,
        root: TileCoords,
        coords: TileCoords,
    ) -> bool {
        self.tiles.get(tile_index(scheme, root, coords))
    }

    /// Whether the tile at `coords` has its content `content`.
    pub fn content_available(
        &self,
        scheme: SubdivisionScheme,
        root: TileCoords,
        coords: TileCoords,
        content: usize,
    ) -> bool {
        self.contents
            .get(content)
            .is_some_and(|a| a.get(tile_index(scheme, root, coords)))
    }

    /// Whether the subtree rooted at `coords`, one level below this
    /// subtree's last, exists.
    pub fn child_subtree_available(
        &self,
        scheme: SubdivisionScheme,
        root: TileCoords,
        coords: TileCoords,
    ) -> bool {
        let offset = coords.offset_from_ancestor(coords.level - root.level);
        self.child_subtrees.get(offset.morton_index(scheme))
    }
}

/// The index of `coords` in the bitstreams of the subtree rooted at `root`:
/// the tiles of the levels above, then its Morton index in its level.
pub fn tile_index(scheme: SubdivisionScheme, root: TileCoords, coords: TileCoords) -> u64 {
    let offset = coords.offset_from_ancestor(coords.level - root.level);
    let level_offset = ((1u64 << (scheme.bits_per_level() * offset.level)) - 1)
        / (u64::from(scheme.branching_factor()) - 1);
    level_offset + offset.morton_index(scheme)
}

/// The JSON and binary chunks of a binary subtree.
fn split_chunks(bytes: &[u8]) -> Result<(&[u8], &[u8]), SubtreeError> {
    let header = bytes
        .get(..HEADER_LENGTH)
        .ok_or_else(|| error("shorter than its header"))?;
    let u64_at = |at: usize| u64::from_le_bytes(header[at..at + 8].try_into().unwrap());
    let version = u32::from_le_bytes(header[4..8].try_into().unwrap());
    if version != 1 {
        return Err(error(format!("version {version}")));
    }
    let json_end = usize::try_from(u64_at(8))
        .ok()
        .and_then(|length| HEADER_LENGTH.checked_add(length))
        .filter(|end| *end <= bytes.len())
        .ok_or_else(|| error("shorter than its JSON chunk"))?;
    let binary_end = usize::try_from(u64_at(16))
        .ok()
        .and_then(|length| json_end.checked_add(length))
        .filter(|end| *end <= bytes.len())
        .ok_or_else(|| error("shorter than its binary chunk"))?;
    Ok((
        &bytes[HEADER_LENGTH..json_end],
        &bytes[json_end..binary_end],
    ))
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;
    use serde_json::json;

    use super::*;

    const QUAD: SubdivisionScheme = SubdivisionScheme::Quadtree;
    const OCT: SubdivisionScheme = SubdivisionScheme::Octree;

    /// A binary subtree of `json` with `binary` as its binary chunk, both
    /// padded to 8 bytes.
    fn binary_subtree(json: &Value, binary: &[u8]) -> Vec<u8> {
        let mut json = serde_json::to_vec(json).unwrap();
        json.resize(json.len().next_multiple_of(8), b' ');
        let mut binary = binary.to_vec();
        binary.resize(binary.len().next_multiple_of(8), 0);
        let mut bytes = b"subt".to_vec();
        bytes.extend(1u32.to_le_bytes());
        bytes.extend((json.len() as u64).to_le_bytes());
        bytes.extend((binary.len() as u64).to_le_bytes());
        bytes.extend(json);
        bytes.extend(binary);
        bytes
    }

    /// The example of the spec: every tile available, some contents in
    /// the internal buffer.
    /// standard: 3D Tiles 1.1 §Subtree Binary Format, §Availability
    #[test]
    fn it_should_read_bitstreams_from_the_binary_chunk() {
        let json = json!({
            "buffers": [{ "byteLength": 16 }],
            "bufferViews": [
                { "buffer": 0, "byteOffset": 0, "byteLength": 1 },
                { "buffer": 0, "byteOffset": 8, "byteLength": 2 }
            ],
            "tileAvailability": { "constant": 1 },
            "contentAvailability": [{ "bitstream": 0, "availableCount": 3 }],
            "childSubtreeAvailability": { "bitstream": 1 }
        });
        let mut binary = [0u8; 16];
        binary[0] = 0b1_1001; // the root and children 2 and 3
        binary[8] = 0b0100; // child subtree 2
        let subtree = Subtree::parse(&binary_subtree(&json, &binary), QUAD, 2, 1).unwrap();

        let root = TileCoords::ROOT;
        assert!(subtree.tile_available(QUAD, root, root.child(3)));
        let available: Vec<_> = [
            root,
            root.child(0),
            root.child(1),
            root.child(2),
            root.child(3),
        ]
        .into_iter()
        .map(|c| subtree.content_available(QUAD, root, c, 0))
        .collect();
        assert_eq!(available, [true, false, false, true, true]);
        let children: Vec<_> = (0..16)
            .map(|i| root.child(i / 4).child(i % 4))
            .filter(|c| subtree.child_subtree_available(QUAD, root, *c))
            .collect();
        assert_eq!(children, [root.child(0).child(2)]);
    }

    /// The subtrees of the CesiumJS test data, written out here: the binary
    /// one of `ImplicitTileset` (its JSON chunk byte for byte), the JSON one
    /// of `ImplicitTilesetWithJsonSubtree`, and that of
    /// `ImplicitMultipleContents` once its external `availability.bin` is
    /// packed into the binary chunk (`packSubtree`).
    /// <https://github.com/CesiumGS/cesium/tree/49f9cfe7c2c06a853748df48f7dd11e240e541cc/Specs/Data/Cesium3DTiles/Implicit>
    /// standard: 3D Tiles 1.1 §Subtree Binary Format, §Subtree JSON Format
    #[test]
    fn it_should_read_the_subtrees_of_the_cesium_test_data() {
        let json = r#"{"tileAvailability":{"constant":1},"contentAvailability":[{"constant":1}],"childSubtreeAvailability":{"constant":0}}    "#;
        let mut binary = b"subt".to_vec();
        binary.extend(1u32.to_le_bytes());
        binary.extend(120u64.to_le_bytes());
        binary.extend(0u64.to_le_bytes());
        binary.extend(json.as_bytes());
        assert_eq!(binary.len(), 144);
        let every_tile = Subtree {
            tiles: Availability::Constant(true),
            contents: vec![Availability::Constant(true)],
            child_subtrees: Availability::Constant(false),
        };
        assert_eq!(Subtree::parse(&binary, QUAD, 2, 1).unwrap(), every_tile);
        assert_eq!(
            Subtree::parse(json.as_bytes(), QUAD, 2, 1).unwrap(),
            every_tile
        );

        let packed = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteOffset": 0, "byteLength": 1 }],
            "tileAvailability": { "constant": 1 },
            "contentAvailability": [{ "constant": 1 }, { "bitstream": 0 }],
            "childSubtreeAvailability": { "constant": 0 }
        });
        let subtree = Subtree::parse(&binary_subtree(&packed, &[0x1e]), QUAD, 2, 2).unwrap();
        // `sky` has content at level 1 only.
        let root = TileCoords::ROOT;
        assert!(!subtree.content_available(QUAD, root, root, 1));
        assert!((0..4).all(|i| subtree.content_available(QUAD, root, root.child(i), 1)));
    }

    /// standard: 3D Tiles 1.1 §Subtree JSON Format; 3DTILES_implicit_tiling
    /// (1.0) names the bitstream `bufferView` and has one content.
    #[test]
    fn it_should_read_a_json_subtree_of_the_1_0_extension() {
        let json = json!({
            "tileAvailability": { "constant": 1 },
            "contentAvailability": { "constant": 0 },
            "childSubtreeAvailability": { "constant": 1 }
        });
        let subtree = Subtree::parse(&serde_json::to_vec(&json).unwrap(), OCT, 3, 1).unwrap();
        assert_eq!(subtree.contents, [Availability::Constant(false)]);
        assert_eq!(subtree.child_subtrees, Availability::Constant(true));

        let json = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteLength": 1 }],
            "tileAvailability": { "bufferView": 0 },
            "childSubtreeAvailability": { "constant": 0 }
        });
        let subtree = Subtree::parse(&binary_subtree(&json, &[0b11]), QUAD, 1, 0).unwrap();
        assert_eq!(subtree.tiles, Availability::Bitstream([0b11].into()));
    }

    /// Without `contentAvailability`, and for contents past those it
    /// lists, no tile has content.
    /// standard: 3D Tiles 1.1 §Subtree JSON Format, §Availability
    #[test]
    fn it_should_make_contents_without_availability_unavailable() {
        let json = json!({
            "tileAvailability": { "constant": 1 },
            "contentAvailability": [{ "constant": 1 }],
            "childSubtreeAvailability": { "constant": 0 }
        });
        let subtree = Subtree::parse(&serde_json::to_vec(&json).unwrap(), QUAD, 2, 2).unwrap();
        let root = TileCoords::ROOT;
        assert!(subtree.content_available(QUAD, root, root, 0));
        assert!(!subtree.content_available(QUAD, root, root, 1));
    }

    #[test]
    fn it_should_reject_external_buffers_short_bitstreams_and_bad_headers() {
        let external = json!({
            "buffers": [{ "uri": "a.bin", "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteLength": 1 }],
            "tileAvailability": { "bitstream": 0 },
            "childSubtreeAvailability": { "constant": 0 }
        });
        let e = Subtree::parse(&serde_json::to_vec(&external).unwrap(), QUAD, 1, 0);
        assert_eq!(
            e.unwrap_err().to_string(),
            "invalid subtree: buffer 0 is external"
        );

        // 21 tiles need 3 bytes.
        let short = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteLength": 2 }],
            "tileAvailability": { "bitstream": 0 },
            "childSubtreeAvailability": { "constant": 0 }
        });
        let e = Subtree::parse(&binary_subtree(&short, &[0xff; 8]), QUAD, 3, 0);
        assert_eq!(
            e.unwrap_err().to_string(),
            "invalid subtree: tileAvailability is shorter than 21 bits"
        );

        let mut bytes = binary_subtree(&short, &[0xff; 8]);
        bytes[4] = 2;
        assert!(Subtree::parse(&bytes, QUAD, 3, 0).is_err());
        assert!(Subtree::parse(&bytes[..30], QUAD, 3, 0).is_err());
        assert!(Subtree::parse(b"{}", QUAD, 0, 0).is_err());
    }

    #[test]
    fn it_should_expand_every_variable_of_a_template_uri() {
        let coords = TileCoords {
            level: 3,
            x: 5,
            y: 6,
            z: 7,
        };
        assert_eq!(coords.expand("c/{level}/{x}_{y}.{z}{x}"), "c/3/5_6.75");
    }

    /// The tile index of a tile reached from the root by the child
    /// indices `path`: the tiles of the levels above it, then the child
    /// indices read as the digits of its Morton index, first the
    /// uppermost.
    /// standard: 3D Tiles 1.1 §Availability (Availability Indexing)
    fn expected_index(scheme: SubdivisionScheme, path: &[u32]) -> u64 {
        let b = u64::from(scheme.branching_factor());
        let level_offset: u64 = (0..path.len() as u32).map(|l| b.pow(l)).sum();
        level_offset + path.iter().fold(0, |m, i| m * b + u64::from(*i))
    }

    proptest! {
        /// standard: 3D Tiles 1.1 §Availability
        #[test]
        fn it_should_index_tiles_in_morton_order(
            octree in any::<bool>(),
            above in prop::collection::vec(0u32..8, 0..6),
            path in prop::collection::vec(0u32..8, 0..6),
        ) {
            let scheme = if octree { OCT } else { QUAD };
            let b = scheme.branching_factor();
            let root = above.iter().fold(TileCoords::ROOT, |c, i| c.child(i % b));
            let path: Vec<_> = path.iter().map(|i| i % b).collect();
            let coords = path.iter().fold(root, |c, i| c.child(*i));
            prop_assert_eq!(tile_index(scheme, root, coords), expected_index(scheme, &path));
        }

        /// A malformed subtree is an error, never a panic.
        #[test]
        fn it_should_parse_any_bytes_without_panicking(
            bytes in prop::collection::vec(any::<u8>(), 0..256),
            header in any::<bool>(),
            levels in 0u32..24,
        ) {
            let mut bytes = bytes;
            if header && bytes.len() >= 8 {
                bytes[..8].copy_from_slice(b"subt\x01\0\0\0");
            }
            let _ = Subtree::parse(&bytes, QUAD, levels, 1);
            let _ = Subtree::parse(&bytes, OCT, levels, 2);
        }
    }
}
