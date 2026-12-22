//! Implicit tiling: tile coordinates and subtree availability.
//! standard: 3D Tiles 1.1 §Implicit Tiling
//! ref: https://github.com/CesiumGS/3d-tiles/blob/b4eedf8fa441beb7360d25d30903a6672cff5f1e/specification/ImplicitTiling/README.adoc

use std::{collections::HashMap, fmt};

use serde::Deserialize;
use serde_json::Value;

use crate::{
    tile_semantics::{TileOverrides, TileSemantics},
    tileset::{METADATA_EXTENSION, SubdivisionScheme},
};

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
    /// Bits above `level` are ignored. `level` is at most 32 in a quadtree
    /// and 21 in an octree, the most a `u64` index holds.
    pub fn morton_index(self, scheme: SubdivisionScheme) -> u64 {
        debug_assert!(
            self.level * scheme.bits_per_level() <= u64::BITS,
            "a level-{} Morton index does not fit in a u64",
            self.level
        );
        let mask = (1u64 << self.level.min(32)) - 1;
        let (x, y, z) = (
            u64::from(self.x) & mask,
            u64::from(self.y) & mask,
            u64::from(self.z) & mask,
        );
        match scheme {
            SubdivisionScheme::Quadtree => spread_by_one(x) | (spread_by_one(y) << 1),
            SubdivisionScheme::Octree => {
                spread_by_two(x) | (spread_by_two(y) << 1) | (spread_by_two(z) << 2)
            }
        }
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

/// The low 32 bits of `v` with a zero between each two: CesiumJS
/// `insertOneSpacing` over 64 bits.
/// ref: https://github.com/CesiumGS/cesium/blob/068c05c/packages/engine/Source/Core/MortonOrder.js#L28-L34
fn spread_by_one(v: u64) -> u64 {
    let v = v & 0xFFFF_FFFF;
    let v = (v | (v << 16)) & 0x0000_FFFF_0000_FFFF;
    let v = (v | (v << 8)) & 0x00FF_00FF_00FF_00FF;
    let v = (v | (v << 4)) & 0x0F0F_0F0F_0F0F_0F0F;
    let v = (v | (v << 2)) & 0x3333_3333_3333_3333;
    (v | (v << 1)) & 0x5555_5555_5555_5555
}

/// The low 21 bits of `v` with two zeros between each two: CesiumJS
/// `insertTwoSpacing` over 64 bits.
/// ref: https://github.com/CesiumGS/cesium/blob/068c05c/packages/engine/Source/Core/MortonOrder.js#L51-L57
fn spread_by_two(v: u64) -> u64 {
    let v = v & 0x1F_FFFF;
    let v = (v | (v << 32)) & 0x001F_0000_0000_FFFF;
    let v = (v | (v << 16)) & 0x001F_0000_FF00_00FF;
    let v = (v | (v << 8)) & 0x100F_00F0_0F00_F00F;
    let v = (v | (v << 4)) & 0x10C3_0C30_C30C_30C3;
    (v | (v << 2)) & 0x1249_2492_4924_9249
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

/// The rows of the available elements in a property table, which packs them
/// in the order of their indices.
/// standard: 3D Tiles 1.1 §Implicit Tiling, Tile Metadata
#[derive(Clone, Debug, PartialEq, Eq)]
struct Rows {
    /// The number of available elements before each [`Self::BLOCK`] bytes
    /// of the bitstream; empty for a constant.
    before: Box<[u64]>,
}

impl Rows {
    const BLOCK: usize = 32;

    fn new(availability: &Availability) -> Self {
        let Availability::Bitstream(bits) = availability else {
            return Self { before: [].into() };
        };
        let before = bits.chunks(Self::BLOCK).scan(0, |total, block| {
            let before = *total;
            *total += count_ones(block);
            Some(before)
        });
        Self {
            before: before.collect(),
        }
    }

    /// The row of the element at `index` of the `availability` the rows are
    /// of; `None` when it is not available.
    fn row(&self, availability: &Availability, index: u64) -> Option<usize> {
        if !availability.get(index) {
            return None;
        }
        let Availability::Bitstream(bits) = availability else {
            return usize::try_from(index).ok();
        };
        let byte = usize::try_from(index / 8).ok()?;
        let block = byte / Self::BLOCK;
        let lower_bits = bits[byte] & ((1u8 << (index % 8)) - 1);
        let row = self.before[block]
            + count_ones(&bits[block * Self::BLOCK..byte])
            + u64::from(lower_bits.count_ones());
        usize::try_from(row).ok()
    }
}

fn count_ones(bytes: &[u8]) -> u64 {
    bytes.iter().map(|b| u64::from(b.count_ones())).sum()
}

/// The availability of the tiles, contents and child subtrees of one
/// subtree, and what its tile metadata gives in place of computed values.
/// Its other metadata is not read.
#[derive(Clone, Debug, PartialEq)]
pub struct Subtree {
    pub tiles: Availability,
    /// One per content of the implicit root tile.
    pub contents: Vec<Availability>,
    pub child_subtrees: Availability,
    pub tile_metadata: Option<TileMetadata>,
}

/// The semantics of the tile property table, with the rows of the tiles.
#[derive(Clone, Debug, PartialEq)]
pub struct TileMetadata {
    semantics: TileSemantics,
    rows: Rows,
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
    /// Read as they are, so that malformed metadata leaves the tiles of the
    /// subtree available.
    property_tables: Option<Value>,
    tile_metadata: Option<Value>,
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
    /// tile; without `contentAvailability` none is available. `schema` is
    /// the root tileset's, which the classes of the metadata are in.
    pub fn parse(
        bytes: &[u8],
        scheme: SubdivisionScheme,
        subtree_levels: u32,
        content_count: usize,
        schema: Option<&Value>,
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
        contents.resize(content_count, Availability::Constant(false));

        // The 1.0 extension is the table itself.
        let tile_table = json
            .extensions
            .as_ref()
            .and_then(|e| e.get(METADATA_EXTENSION))
            .or_else(|| {
                let index = usize::try_from(json.tile_metadata.as_ref()?.as_u64()?).ok()?;
                json.property_tables.as_ref()?.get(index)
            });
        let tile_metadata = tile_table
            .zip(schema)
            .and_then(|(table, schema)| {
                TileSemantics::read(table, schema, |index| view(index).ok())
            })
            .map(|semantics| TileMetadata {
                semantics,
                rows: Rows::new(&tiles),
            });
        Ok(Self {
            tiles,
            contents,
            child_subtrees,
            tile_metadata,
        })
    }

    /// What the metadata of the tile at `coords` gives in place of the
    /// values computed for it.
    pub fn tile_overrides(
        &self,
        scheme: SubdivisionScheme,
        root: TileCoords,
        coords: TileCoords,
    ) -> TileOverrides {
        self.tile_metadata
            .as_ref()
            .and_then(|metadata| {
                let index = tile_index(scheme, root, coords);
                let row = metadata.rows.row(&self.tiles, index)?;
                Some(metadata.semantics.at(row))
            })
            .unwrap_or_default()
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
        let subtree = Subtree::parse(&binary_subtree(&json, &binary), QUAD, 2, 1, None).unwrap();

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
            tile_metadata: None,
        };
        assert_eq!(
            Subtree::parse(&binary, QUAD, 2, 1, None).unwrap(),
            every_tile
        );
        assert_eq!(
            Subtree::parse(json.as_bytes(), QUAD, 2, 1, None).unwrap(),
            every_tile
        );

        let packed = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteOffset": 0, "byteLength": 1 }],
            "tileAvailability": { "constant": 1 },
            "contentAvailability": [{ "constant": 1 }, { "bitstream": 0 }],
            "childSubtreeAvailability": { "constant": 0 }
        });
        let subtree = Subtree::parse(&binary_subtree(&packed, &[0x1e]), QUAD, 2, 2, None).unwrap();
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
        let subtree = Subtree::parse(&serde_json::to_vec(&json).unwrap(), OCT, 3, 1, None).unwrap();
        assert_eq!(subtree.contents, [Availability::Constant(false)]);
        assert_eq!(subtree.child_subtrees, Availability::Constant(true));

        let json = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteLength": 1 }],
            "tileAvailability": { "bufferView": 0 },
            "childSubtreeAvailability": { "constant": 0 }
        });
        let subtree = Subtree::parse(&binary_subtree(&json, &[0b11]), QUAD, 1, 0, None).unwrap();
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
        let subtree =
            Subtree::parse(&serde_json::to_vec(&json).unwrap(), QUAD, 2, 2, None).unwrap();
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
        let e = Subtree::parse(&serde_json::to_vec(&external).unwrap(), QUAD, 1, 0, None);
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
        let e = Subtree::parse(&binary_subtree(&short, &[0xff; 8]), QUAD, 3, 0, None);
        assert_eq!(
            e.unwrap_err().to_string(),
            "invalid subtree: tileAvailability is shorter than 21 bits"
        );

        let mut bytes = binary_subtree(&short, &[0xff; 8]);
        bytes[4] = 2;
        assert!(Subtree::parse(&bytes, QUAD, 3, 0, None).is_err());
        assert!(Subtree::parse(&bytes[..30], QUAD, 3, 0, None).is_err());
        assert!(Subtree::parse(b"{}", QUAD, 0, 0, None).is_err());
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

    /// An octree index past level 21 needs more than 64 bits.
    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "does not fit in a u64")]
    fn it_should_reject_an_octree_level_past_21() {
        TileCoords {
            level: 22,
            x: 0,
            y: 0,
            z: 0,
        }
        .morton_index(OCT);
    }

    /// A JSON value with the keys a property of a table or class has.
    fn malformed_metadata() -> impl Strategy<Value = Value> {
        let leaf = prop_oneof![
            Just(Value::Null),
            any::<bool>().prop_map(Value::from),
            (0u64..4).prop_map(Value::from),
            any::<u64>().prop_map(Value::from),
            any::<f64>().prop_map(Value::from),
            prop::sample::select(vec!["SCALAR", "VEC3", "UINT8", "FLOAT64", "STRING", "x"])
                .prop_map(Value::from),
        ];
        let keys = prop::sample::select(vec![
            "values",
            "bufferView",
            "offset",
            "scale",
            "array",
            "count",
            "componentType",
            "normalized",
            "noData",
            "default",
        ]);
        leaf.prop_recursive(2, 16, 6, move |inner| {
            prop_oneof![
                prop::collection::vec(inner.clone(), 0..5).prop_map(Value::from),
                prop::collection::btree_map(keys.clone(), inner, 0..6)
                    .prop_map(|map| map.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()),
            ]
        })
    }

    /// Only the available tiles have a row in the metadata, in the order of
    /// their indices.
    /// standard: 3D Tiles 1.1 §Implicit Tiling, Tile Metadata
    #[test]
    fn it_should_read_the_tile_metadata_of_a_sparse_subtree() {
        let schema = json!({ "classes": { "tile": { "properties": {
            "e": { "type": "SCALAR", "componentType": "UINT8", "semantic": "TILE_GEOMETRIC_ERROR" },
        } } } });
        let json = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [
                { "buffer": 0, "byteOffset": 0, "byteLength": 1 },
                { "buffer": 0, "byteOffset": 1, "byteLength": 3 },
            ],
            "tileAvailability": { "bitstream": 0 },
            "childSubtreeAvailability": { "constant": 0 },
            "tileMetadata": 0,
            "propertyTables": [{
                "class": "tile",
                "count": 3,
                "properties": { "e": { "values": 1 } },
            }],
        });
        // The subtree's root and its children 1 and 3.
        let bytes = binary_subtree(&json, &[0b1_0101, 70, 71, 72]);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 0, Some(&schema)).unwrap();
        // A subtree whose root is not the implicit root.
        let root = TileCoords::ROOT.child(2).child(1);
        let error = |coords| subtree.tile_overrides(QUAD, root, coords).geometric_error;
        assert_eq!(error(root), Some(70.));
        let children = [0, 1, 2, 3].map(|i| error(root.child(i)));
        assert_eq!(children, [None, Some(71.), None, Some(72.)]);

        // Without the schema there is no metadata.
        let subtree = Subtree::parse(&bytes, QUAD, 2, 0, None).unwrap();
        assert_eq!(subtree.tile_metadata, None);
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

        /// The Morton index interleaves the bits of x, y and z, x lowest,
        /// over the tile's level.
        /// standard: 3D Tiles 1.1 §Availability
        #[test]
        fn it_should_interleave_the_bits_of_the_coordinates(
            octree in any::<bool>(),
            level in 0u32..=32,
            x in any::<u32>(),
            y in any::<u32>(),
            z in any::<u32>(),
        ) {
            let (scheme, dims, level) = if octree { (OCT, 3, level.min(21)) } else { (QUAD, 2, level) };
            let expected = (0..level).fold(0u64, |index, bit| {
                [x, y, z][..dims as usize].iter().enumerate().fold(index, |index, (d, c)| {
                    index | (u64::from((c >> bit) & 1) << (bit * dims + d as u32))
                })
            });
            prop_assert_eq!(TileCoords { level, x, y, z }.morton_index(scheme), expected);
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
            let _ = Subtree::parse(&bytes, QUAD, levels, 1, None);
            let _ = Subtree::parse(&bytes, OCT, levels, 2, None);
        }

        /// The row of an available element is the number of those before
        /// it; one that is not available has none.
        /// standard: 3D Tiles 1.1 §Implicit Tiling, Tile Metadata
        #[test]
        fn it_should_number_the_rows_of_the_available_elements(
            bits in prop::collection::vec(any::<u8>(), 0..200),
        ) {
            let availability = Availability::Bitstream(bits.clone().into());
            let rows = Rows::new(&availability);
            let mut expected = 0;
            for index in 0..bits.len() as u64 * 8 + 9 {
                let available = availability.get(index);
                prop_assert_eq!(
                    rows.row(&availability, index),
                    available.then_some(expected),
                    "index {}", index
                );
                expected += usize::from(available);
            }
        }

        /// Metadata that is malformed, or whose values do not fit, neither
        /// panics nor takes the tiles away.
        #[test]
        fn it_should_read_the_tiles_beside_any_metadata(
            table in malformed_metadata(),
            class_property in malformed_metadata(),
            index in malformed_metadata(),
            view in (0u64..80, 0u64..80),
        ) {
            let json = json!({
                "buffers": [{ "byteLength": 64 }],
                "bufferViews": [{ "buffer": 0, "byteOffset": view.0, "byteLength": view.1 }],
                "tileAvailability": { "constant": 1 },
                "childSubtreeAvailability": { "constant": 0 },
                "tileMetadata": index,
                "propertyTables": [{ "class": "tile", "properties": { "p": table } }],
            });
            let mut definition = json!({
                "type": "SCALAR", "componentType": "FLOAT32", "semantic": "TILE_GEOMETRIC_ERROR",
            });
            if let Some(fields) = class_property.as_object() {
                for (key, value) in fields {
                    definition[key] = value.clone();
                }
            }
            let schema = json!({ "classes": { "tile": { "properties": { "p": definition } } } });
            let bytes = binary_subtree(&json, &[0xff; 64]);
            let subtree = Subtree::parse(&bytes, QUAD, 3, 0, Some(&schema)).unwrap();
            let root = TileCoords::ROOT;
            for coords in [root, root.child(3), root.child(3).child(3)] {
                prop_assert!(subtree.tile_available(QUAD, root, coords));
                let error = subtree.tile_overrides(QUAD, root, coords).geometric_error;
                prop_assert!(error.is_none_or(f64::is_finite));
            }
        }
    }
}

/// Cases ported from the CesiumJS specs (Apache-2.0), with their inputs and
/// expected values:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Specs/Scene/ImplicitSubtreeSpec.js>
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Specs/Scene/ImplicitTileCoordinatesSpec.js>
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Specs/Core/MortonOrderSpec.js>
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Specs/Scene/ImplicitAvailabilityBitstreamSpec.js>
///
/// The subtrees are built from the same descriptions as CesiumJS's
/// `ImplicitTilingTester.generateSubtreeBuffers`, with every buffer in the
/// binary chunk: the shape the engine gets once `packSubtree` embedded the
/// external ones. Cases of APIs Navara does not have (ancestors, parent
/// Morton index, argument checks, metadata, glTF subtrees) are not ported.
#[cfg(test)]
mod cesium_specs {
    use serde_json::{Value, json};

    use super::*;

    const QUAD: SubdivisionScheme = SubdivisionScheme::Quadtree;
    const OCT: SubdivisionScheme = SubdivisionScheme::Octree;

    /// An availability descriptor of `ImplicitTilingTester`: a string of
    /// bits, the first the lowest, or a constant.
    #[derive(Clone, Copy)]
    enum Desc {
        Bits(&'static str),
        Constant(u8),
        /// The bitstream of the tile availability's buffer view.
        SharesTileBuffer,
    }

    /// The subtree `ImplicitTilingTester.generateSubtreeBuffers` builds:
    /// one 8-byte aligned buffer view per bitstream, in the order tile,
    /// contents, child subtrees. `contents: None` leaves out
    /// `contentAvailability`; one content is written as an object, as the
    /// tester does; `legacy` names the bitstream `bufferView`.
    fn generate(tile: Desc, contents: Option<&[Desc]>, child: Desc, legacy: bool) -> Vec<u8> {
        let key = if legacy { "bufferView" } else { "bitstream" };
        let mut binary = vec![];
        let mut views = vec![];
        let availability = |desc: Desc, binary: &mut Vec<u8>, views: &mut Vec<Value>| match desc {
            Desc::Constant(c) => json!({ "constant": c }),
            Desc::SharesTileBuffer => json!({ key: 0 }),
            Desc::Bits(bits) => {
                let byte_length = bits.len().div_ceil(8);
                let mut bytes = vec![0u8; byte_length.next_multiple_of(8)];
                for (i, bit) in bits.bytes().enumerate() {
                    bytes[i / 8] |= (bit - b'0') << (i % 8);
                }
                views.push(json!({
                    "buffer": 0,
                    "byteOffset": binary.len(),
                    "byteLength": byte_length,
                }));
                binary.extend(bytes);
                json!({ key: views.len() - 1 })
            }
        };
        let tile = availability(tile, &mut binary, &mut views);
        let contents = contents.map(|contents| {
            contents
                .iter()
                .map(|d| availability(*d, &mut binary, &mut views))
                .collect::<Vec<_>>()
        });
        let child = availability(child, &mut binary, &mut views);
        let mut subtree = json!({
            "tileAvailability": tile,
            "childSubtreeAvailability": child,
        });
        if !views.is_empty() {
            subtree["buffers"] = json!([{ "byteLength": binary.len() }]);
            subtree["bufferViews"] = Value::Array(views);
        }
        match contents.as_deref() {
            Some([one]) => subtree["contentAvailability"] = one.clone(),
            Some(many) => subtree["contentAvailability"] = Value::Array(many.to_vec()),
            None => {}
        }
        let mut json = serde_json::to_vec(&subtree).unwrap();
        json.resize(json.len().next_multiple_of(8), b' ');
        let mut bytes = b"subt".to_vec();
        bytes.extend(1u32.to_le_bytes());
        bytes.extend((json.len() as u64).to_le_bytes());
        bytes.extend((binary.len() as u64).to_le_bytes());
        bytes.extend(json);
        bytes.extend(binary);
        bytes
    }

    /// `ImplicitTileCoordinates.fromTileIndex`: the level whose range holds
    /// `index`, then the Morton index within it deinterleaved.
    fn from_tile_index(scheme: SubdivisionScheme, index: u64) -> TileCoords {
        let b = u64::from(scheme.branching_factor());
        let (mut level, mut offset) = (0, 0);
        while index >= offset + b.pow(level) {
            offset += b.pow(level);
            level += 1;
        }
        from_morton_index(scheme, level, index - offset)
    }

    /// `ImplicitTileCoordinates.fromMortonIndex` (`MortonOrder.decode2D` /
    /// `decode3D`).
    fn from_morton_index(scheme: SubdivisionScheme, level: u32, morton: u64) -> TileCoords {
        let dims = scheme.bits_per_level();
        let mut c = [0u32; 3];
        for bit in 0..level {
            for (d, c) in c.iter_mut().enumerate().take(dims as usize) {
                *c |= (((morton >> (bit * dims + d as u32)) & 1) as u32) << bit;
            }
        }
        TileCoords {
            level,
            x: c[0],
            y: c[1],
            z: c[2],
        }
    }

    fn expanded(desc: Desc, length: u64) -> Vec<bool> {
        match desc {
            Desc::Bits(bits) => bits.bytes().map(|b| b == b'1').collect(),
            Desc::Constant(c) => vec![c == 1; length as usize],
            Desc::SharesTileBuffer => unreachable!(),
        }
    }

    /// The spec's `expectTileAvailability`, `expectContentAvailability`
    /// and `expectChildSubtreeAvailability`: by index, and by the
    /// coordinates `fromTileIndex` / `fromMortonIndex` give that index.
    fn expect_availability(
        subtree: &Subtree,
        scheme: SubdivisionScheme,
        levels: u32,
        tile: Desc,
        contents: &[Desc],
        child: Desc,
    ) {
        let b = u64::from(scheme.branching_factor());
        let tile_bits = (b.pow(levels) - 1) / (b - 1);
        let root = TileCoords::ROOT;
        for (i, expected) in expanded(tile, tile_bits).into_iter().enumerate() {
            let coords = from_tile_index(scheme, i as u64);
            assert_eq!(subtree.tiles.get(i as u64), expected, "tile {i}");
            assert_eq!(
                subtree.tile_available(scheme, root, coords),
                expected,
                "tile {coords:?}"
            );
        }
        for (c, desc) in contents.iter().enumerate() {
            for (i, expected) in expanded(*desc, tile_bits).into_iter().enumerate() {
                let coords = from_tile_index(scheme, i as u64);
                assert_eq!(
                    subtree.contents[c].get(i as u64),
                    expected,
                    "content {c} {i}"
                );
                assert_eq!(subtree.content_available(scheme, root, coords, c), expected);
            }
        }
        for (i, expected) in expanded(child, b.pow(levels)).into_iter().enumerate() {
            let coords = from_morton_index(scheme, levels, i as u64);
            assert_eq!(subtree.child_subtrees.get(i as u64), expected, "child {i}");
            assert_eq!(
                subtree.child_subtree_available(scheme, root, coords),
                expected,
                "child {coords:?}"
            );
        }
    }

    const TILES: Desc = Desc::Bits("11010");
    const CONTENTS: Desc = Desc::Bits("11000");
    const CHILDREN: Desc = Desc::Bits("1111000010100000");

    /// "gets availability from internal buffer", "gets availability from
    /// external buffer" and "gets availability from JSON and external
    /// buffers" (the same bits, embedded).
    #[test]
    fn it_should_get_availability_from_the_binary_chunk() {
        let bytes = generate(TILES, Some(&[CONTENTS]), CHILDREN, false);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 1, None).unwrap();
        expect_availability(&subtree, QUAD, 2, TILES, &[CONTENTS], CHILDREN);
    }

    /// "gets availability from JSON constants".
    #[test]
    fn it_should_get_availability_from_json_constants() {
        let json = json!({
            "tileAvailability": { "constant": 1 },
            "contentAvailability": { "constant": 1 },
            "childSubtreeAvailability": { "constant": 0 },
        });
        let subtree =
            Subtree::parse(&serde_json::to_vec(&json).unwrap(), QUAD, 2, 1, None).unwrap();
        let (tiles, contents, children) =
            (Desc::Bits("11111"), Desc::Bits("11111"), Desc::Constant(0));
        expect_availability(&subtree, QUAD, 2, tiles, &[contents], children);
    }

    /// "gets availability with bufferViews" (backwards compatibility).
    #[test]
    fn it_should_get_availability_with_buffer_views() {
        let bytes = generate(TILES, Some(&[CONTENTS]), CHILDREN, true);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 1, None).unwrap();
        expect_availability(&subtree, QUAD, 2, TILES, &[CONTENTS], CHILDREN);
    }

    /// "tile and content availability can share the same buffer".
    #[test]
    fn it_should_share_the_tile_buffer_with_the_content() {
        let bytes = generate(TILES, Some(&[Desc::SharesTileBuffer]), CHILDREN, false);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 1, None).unwrap();
        expect_availability(&subtree, QUAD, 2, TILES, &[TILES], CHILDREN);
    }

    /// "missing contentAvailability is interpreted as 0s".
    #[test]
    fn it_should_read_a_missing_content_availability_as_zeros() {
        let bytes = generate(TILES, None, CHILDREN, false);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 1, None).unwrap();
        expect_availability(&subtree, QUAD, 2, TILES, &[Desc::Constant(0)], CHILDREN);
    }

    /// "availability works for quadtrees" and "availability works for
    /// octrees".
    #[test]
    fn it_should_read_availability_of_quadtrees_and_octrees() {
        let (one, zero) = (Desc::Constant(1), Desc::Constant(0));
        let bytes = generate(one, Some(&[one]), zero, false);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 1, None).unwrap();
        expect_availability(&subtree, QUAD, 2, one, &[one], zero);

        let (tiles, contents) = (Desc::Bits("110101111"), Desc::Bits("110101011"));
        let bytes = generate(tiles, Some(&[contents]), one, false);
        let subtree = Subtree::parse(&bytes, OCT, 2, 1, None).unwrap();
        expect_availability(&subtree, OCT, 2, tiles, &[contents], one);
    }

    /// "handles subtree with constant-only data".
    #[test]
    fn it_should_read_a_constant_only_subtree() {
        let (one, zero) = (Desc::Constant(1), Desc::Constant(0));
        let bytes = generate(one, Some(&[zero]), zero, false);
        let subtree = Subtree::parse(&bytes, OCT, 2, 1, None).unwrap();
        expect_availability(&subtree, OCT, 2, one, &[zero], zero);
    }

    /// "computes level offset" (level 2 of an octree starts at 9),
    /// "getTileIndex computes bit index for a tile in the subtree" and
    /// "getChildSubtreeIndex computes bit index for a tile in the subtree".
    #[test]
    fn it_should_index_tiles_and_child_subtrees_in_the_subtree() {
        let root = TileCoords::ROOT;
        let at = |level, x, y, z| TileCoords { level, x, y, z };
        assert_eq!(tile_index(OCT, root, at(2, 0, 0, 0)), 9);

        let tiles = Desc::Bits("11000");
        let children = Desc::Bits("100000000000000");
        let bytes = generate(tiles, Some(&[tiles]), children, false);
        let subtree = Subtree::parse(&bytes, QUAD, 2, 1, None).unwrap();
        let full = at(1, 0, 0, 0);
        assert_eq!(tile_index(QUAD, root, full), 1);
        assert!(subtree.tile_available(QUAD, root, full));
        assert!(subtree.content_available(QUAD, root, full, 0));
        let empty = at(1, 1, 1, 0);
        assert_eq!(tile_index(QUAD, root, empty), 4);
        assert!(!subtree.tile_available(QUAD, root, empty));
        assert!(!subtree.content_available(QUAD, root, empty, 0));
        assert!(subtree.child_subtree_available(QUAD, root, at(2, 0, 0, 0)));
        assert!(!subtree.child_subtree_available(QUAD, root, at(2, 1, 1, 0)));
    }

    /// `ImplicitTileCoordinatesSpec`: "getChildCoordinates works as
    /// expected", "mortonIndex works as expected", "tileIndex works as
    /// expected" and "getTemplateValues works as expected", for quadtrees
    /// and octrees.
    #[test]
    fn it_should_compute_coordinates_and_indices() {
        let at = |level, x, y, z| TileCoords { level, x, y, z };
        let quad: Vec<_> = (0..4).map(|i| at(1, 0, 0, 0).child(i)).collect();
        assert_eq!(
            quad,
            [
                at(2, 0, 0, 0),
                at(2, 1, 0, 0),
                at(2, 0, 1, 0),
                at(2, 1, 1, 0)
            ]
        );
        let oct: Vec<_> = (0..8).map(|i| at(1, 0, 1, 1).child(i)).collect();
        assert_eq!(
            oct,
            [
                at(2, 0, 2, 2),
                at(2, 1, 2, 2),
                at(2, 0, 3, 2),
                at(2, 1, 3, 2),
                at(2, 0, 2, 3),
                at(2, 1, 2, 3),
                at(2, 0, 3, 3),
                at(2, 1, 3, 3),
            ]
        );
        assert_eq!(at(4, 5, 11, 0).morton_index(QUAD), 155);
        assert_eq!(at(6, 7, 15, 32).morton_index(OCT), 132315);
        assert_eq!(tile_index(QUAD, TileCoords::ROOT, at(4, 5, 11, 0)), 240);
        assert_eq!(tile_index(OCT, TileCoords::ROOT, at(6, 7, 15, 32)), 169764);
        assert_eq!(from_tile_index(QUAD, 63), at(3, 0, 7, 0));
        assert_eq!(from_tile_index(OCT, 52), at(2, 3, 1, 2));
        assert_eq!(at(4, 3, 2, 1).expand("{level}/{x}/{y}/{z}"), "4/3/2/1");
    }

    /// `MortonOrderSpec`: "encode2D works" and "encode3D works", as the
    /// Morton index of a tile at a level deep enough for the inputs.
    #[test]
    fn it_should_encode_morton_indices() {
        let quad = |x, y| {
            TileCoords {
                level: 16,
                x,
                y,
                z: 0,
            }
            .morton_index(QUAD)
        };
        let cases2 = [
            ((0, 0), 0),
            ((1, 0), 1),
            ((0, 1), 2),
            ((1, 1), 3),
            ((2, 0), 4),
            ((3, 0), 5),
            ((2, 1), 6),
            ((3, 1), 7),
            ((7, 5), 55),
            ((65535, 65535), 4294967295),
            ((65535, 0), 1431655765),
            ((0, 65535), 2863311530),
        ];
        for ((x, y), expected) in cases2 {
            assert_eq!(quad(x, y), expected, "encode2D({x}, {y})");
        }
        let oct = |x, y, z| TileCoords { level: 10, x, y, z }.morton_index(OCT);
        let cases3 = [
            ((0, 0, 0), 0),
            ((1, 0, 0), 1),
            ((0, 1, 0), 2),
            ((1, 1, 0), 3),
            ((0, 0, 1), 4),
            ((1, 0, 1), 5),
            ((0, 1, 1), 6),
            ((1, 1, 1), 7),
            ((1, 3, 3), 55),
            ((1023, 1023, 1023), 1073741823),
            ((1023, 0, 0), 153391689),
            ((0, 1023, 0), 306783378),
            ((0, 0, 1023), 613566756),
        ];
        for ((x, y, z), expected) in cases3 {
            assert_eq!(oct(x, y, z), expected, "encode3D({x}, {y}, {z})");
        }
    }

    /// `ImplicitAvailabilityBitstreamSpec`: "reads bits from constant" and
    /// "reads bits from bitstream".
    #[test]
    fn it_should_read_bits() {
        assert!((0..21).all(|i| Availability::Constant(true).get(i)));
        let bits = Availability::Bitstream([0xfa, 0x01].into());
        let read: Vec<_> = (0..9).map(|i| bits.get(i)).collect();
        assert_eq!(
            read,
            [false, true, false, true, true, true, true, true, true]
        );
    }

    /// "throws on mismatched bitLength and bitstream.length", there 17 bits
    /// in 2 bytes: here the 21 tiles of a 3-level quadtree subtree in 2.
    #[test]
    fn it_should_reject_a_bitstream_shorter_than_its_bits() {
        let json = json!({
            "buffers": [{ "byteLength": 8 }],
            "bufferViews": [{ "buffer": 0, "byteLength": 2 }],
            "tileAvailability": { "bitstream": 0 },
            "childSubtreeAvailability": { "constant": 0 },
        });
        let mut bytes = b"subt".to_vec();
        let mut text = serde_json::to_vec(&json).unwrap();
        text.resize(text.len().next_multiple_of(8), b' ');
        bytes.extend(1u32.to_le_bytes());
        bytes.extend((text.len() as u64).to_le_bytes());
        bytes.extend(8u64.to_le_bytes());
        bytes.extend(text);
        bytes.extend([0xff, 0x02, 0, 0, 0, 0, 0, 0]);
        assert!(Subtree::parse(&bytes, QUAD, 3, 0, None).is_err());
    }
}
