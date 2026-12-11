//! Implicit tiling, as CesiumJS derives it: the tile with `implicitTiling`
//! is a placeholder whose content is the root subtree, and once that
//! subtree loads, its only child is the implicit tile at level 0. Each tile
//! at the bottom of a subtree has placeholders for the child subtrees
//! available under it.
//! <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Implicit3DTileContent.js#L341-L433>

use std::{f64::consts::PI, sync::Arc};

use bevy_ecs::entity::Entity;
use navara_core::BoundingVolume;
use navara_math::Transform;
use navara_parser::cesium3dtiles::{
    implicit::{Subtree, TileCoords},
    tileset::{ImplicitTiling, Refine, SubdivisionScheme, Tile},
};
use smallvec::SmallVec;

use super::{
    Cesium3dTileContent, Cesium3dTileContentState, ContentKind, ContentSlot, TilesetMetadataScope,
    component::{box_volume, region_volume},
};

/// What every tile of one implicit tree shares: the implicit root tile of
/// the tileset JSON, with its templates.
#[derive(Debug)]
pub struct ImplicitRoot {
    pub scheme: SubdivisionScheme,
    pub subtree_levels: u32,
    subtree_uri: String,
    /// The content templates, by content index: `None` where the format is
    /// not supported. Their metadata and group apply to every content.
    contents: Vec<Option<ContentSlot>>,
    volume: RootVolume,
    geometric_error: f64,
    refine: Refine,
    /// The world transform of the implicit root tile, which every implicit
    /// tile shares.
    transform: Transform,
}

/// The volume of the implicit root tile: those implicit tiling subdivides.
#[derive(Debug, Clone, Copy)]
enum RootVolume {
    Region([f64; 6]),
    Box([f64; 12]),
}

/// Where a tile is in an implicit tree.
#[derive(Debug, Clone)]
pub struct ImplicitTile {
    pub root: Arc<ImplicitRoot>,
    pub coords: TileCoords,
    /// The subtree that holds the tile's availability. `None` for a
    /// placeholder, whose content is the subtree rooted at `coords`.
    pub subtree: Option<SubtreeRef>,
}

/// A loaded subtree: its key in
/// [`Cesium3dTilesNestedTreeMap`](super::Cesium3dTilesNestedTreeMap), the
/// requester of its placeholder, and the coordinates of its root.
#[derive(Debug, Clone, Copy)]
pub struct SubtreeRef {
    pub key: Entity,
    pub root: TileCoords,
}

/// A tile under an implicit tile: a tile of `subtree`, or, without one, a
/// placeholder for the subtree rooted at `coords`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ImplicitChild {
    pub coords: TileCoords,
    pub subtree: Option<SubtreeRef>,
}

impl ImplicitRoot {
    /// The implicit root of `tile`, whose world transform and refine are
    /// given; an error when its volume cannot be subdivided.
    pub fn new(
        tile: &Tile,
        implicit: &ImplicitTiling,
        transform: Transform,
        refine: Refine,
        scope: &TilesetMetadataScope,
    ) -> Result<Self, &'static str> {
        let volume = match (tile.bounding_volume.region, tile.bounding_volume.box_) {
            (Some(region), _) => RootVolume::Region(region),
            (_, Some(box_)) => RootVolume::Box(box_),
            _ => return Err("only a region or box can be subdivided"),
        };
        let contents = tile
            .content
            .iter()
            .chain(tile.contents.iter().flatten())
            .map(|content| ContentSlot::new(content, None, scope))
            .collect();
        Ok(Self {
            scheme: implicit.subdivision_scheme,
            subtree_levels: implicit.subtree_levels,
            subtree_uri: implicit.subtrees.uri.clone(),
            contents,
            volume,
            geometric_error: tile.geometric_error,
            refine,
            transform,
        })
    }

    pub fn content_count(&self) -> usize {
        self.contents.len()
    }

    /// The slot of the subtree rooted at `coords`.
    pub fn subtree_slot(&self, coords: TileCoords) -> ContentSlot {
        ContentSlot {
            uri: coords.expand(&self.subtree_uri),
            kind: ContentKind::Subtree,
            data_requester_id: None,
            rendered_tile_id: None,
            metadata: None,
        }
    }

    /// The placeholder for the subtree rooted at `coords`.
    pub fn placeholder(self: &Arc<Self>, coords: TileCoords) -> Cesium3dTileContent {
        let mut contents = SmallVec::new();
        contents.push(self.subtree_slot(coords));
        self.tile_with(coords, contents, None)
    }

    /// The tile at `coords` of `subtree`, with its available contents.
    pub fn tile(
        self: &Arc<Self>,
        coords: TileCoords,
        subtree_ref: SubtreeRef,
        subtree: &Subtree,
    ) -> Cesium3dTileContent {
        let mut contents = SmallVec::new();
        let mut skipped = false;
        for (i, template) in self.contents.iter().enumerate() {
            if !subtree.content_available(self.scheme, subtree_ref.root, coords, i) {
                continue;
            }
            let Some(template) = template else {
                skipped = true;
                continue;
            };
            contents.push(ContentSlot {
                uri: coords.expand(&template.uri),
                kind: template.kind,
                data_requester_id: None,
                rendered_tile_id: None,
                metadata: template.metadata.clone(),
            });
        }
        let mut tile = self.tile_with(coords, contents, Some(subtree_ref));
        tile.skipped_content = skipped && tile.contents.is_empty();
        tile
    }

    fn tile_with(
        self: &Arc<Self>,
        coords: TileCoords,
        contents: SmallVec<[ContentSlot; 1]>,
        subtree: Option<SubtreeRef>,
    ) -> Cesium3dTileContent {
        Cesium3dTileContent {
            contents,
            children: None,
            bounding_volume: Some(self.volume_at(coords)),
            refine: self.refine,
            transform: self.transform,
            geometric_error: self.geometric_error / 2f64.powi(coords.level as i32),
            implicit: Some(ImplicitTile {
                root: Arc::clone(self),
                coords,
                subtree,
            }),
            skipped_content: false,
            state: Cesium3dTileContentState::default(),
        }
    }

    /// The volume of the tile at `coords`, computed from the root's for
    /// its level rather than from its parent's.
    /// standard: 3D Tiles 1.1 §Implicit Tiling, Subdivision Rules
    fn volume_at(&self, coords: TileCoords) -> BoundingVolume {
        let scale = 0.5f64.powi(coords.level as i32);
        let octree = self.scheme == SubdivisionScheme::Octree;
        match self.volume {
            RootVolume::Region(region) => {
                region_volume(subdivide_region(region, scale, coords, octree))
            }
            RootVolume::Box(box_) => {
                box_volume(subdivide_box(box_, scale, coords, octree), &self.transform)
            }
        }
    }
}

/// As CesiumJS `deriveBoundingRegion`: west to east and south to north in
/// `1 / scale` parts, and bottom to top in an octree.
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Implicit3DTileContent.js#L1063-L1112>
fn subdivide_region(
    [west, south, east, north, min_height, max_height]: [f64; 6],
    scale: f64,
    coords: TileCoords,
    octree: bool,
) -> [f64; 6] {
    // A region across the antimeridian has its east below its west.
    let width = if east < west {
        east - west + 2. * PI
    } else {
        east - west
    } * scale;
    let height = (north - south) * scale;
    let child_west = wrap_longitude(west + f64::from(coords.x) * width);
    let child_south = south + f64::from(coords.y) * height;
    let (mut bottom, mut top) = (min_height, max_height);
    if octree {
        let thickness = (max_height - min_height) * scale;
        bottom += f64::from(coords.z) * thickness;
        top = bottom + thickness;
    }
    [
        child_west,
        child_south,
        wrap_longitude(child_west + width),
        child_south + height,
        bottom,
        top,
    ]
}

/// A longitude in [-π, π]; one that passes π by a rounding error stays
/// π, as in CesiumJS `negativePiToPi`, so that the east edge of a tile at
/// π does not wrap to -π.
fn wrap_longitude(longitude: f64) -> f64 {
    const EPSILON: f64 = 1e-14;
    if longitude <= PI {
        longitude
    } else if longitude - PI < EPSILON {
        PI
    } else {
        longitude - 2. * PI
    }
}

/// As CesiumJS `deriveBoundingBox`: the first two half axes, and in an
/// octree the third, scaled by `scale`, about the child's center.
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Implicit3DTileContent.js#L986-L1061>
fn subdivide_box(box_: [f64; 12], scale: f64, coords: TileCoords, octree: bool) -> [f64; 12] {
    // The child's center in the root box's frame, each axis in [-1, 1].
    let center = |i: u32| -1. + (2. * f64::from(i) + 1.) * scale;
    let model = [
        center(coords.x),
        center(coords.y),
        if octree { center(coords.z) } else { 0. },
    ];
    let axis_scale = [scale, scale, if octree { scale } else { 1. }];
    let mut child = [0.; 12];
    for k in 0..3 {
        child[k] = box_[k] + (0..3).map(|a| box_[3 + 3 * a + k] * model[a]).sum::<f64>();
    }
    for a in 0..3 {
        for k in 0..3 {
            child[3 + 3 * a + k] = box_[3 + 3 * a + k] * axis_scale[a];
        }
    }
    child
}

/// The tiles under `tile` of a loaded subtree `subtree`: the available
/// children, or, at the bottom of the subtree, placeholders for the
/// available child subtrees.
pub(crate) fn implicit_children(
    tile: &ImplicitTile,
    subtree_ref: SubtreeRef,
    subtree: &Subtree,
) -> SmallVec<[ImplicitChild; 8]> {
    let root = &tile.root;
    let at_bottom = tile.coords.level + 1 - subtree_ref.root.level >= root.subtree_levels;
    let mut children = SmallVec::new();
    for i in 0..root.scheme.branching_factor() {
        let coords = tile.coords.child(i);
        if at_bottom {
            if subtree.child_subtree_available(root.scheme, subtree_ref.root, coords) {
                children.push(ImplicitChild {
                    coords,
                    subtree: None,
                });
            }
        } else if subtree.tile_available(root.scheme, subtree_ref.root, coords) {
            children.push(ImplicitChild {
                coords,
                subtree: Some(subtree_ref),
            });
        }
    }
    children
}

#[cfg(test)]
mod tests {
    use navara_parser::cesium3dtiles::implicit::Availability;

    use super::*;

    fn coords(level: u32, x: u32, y: u32, z: u32) -> TileCoords {
        TileCoords { level, x, y, z }
    }

    /// The eastmost tile of a global region ends at π at every level,
    /// where `west + width` can round past it.
    #[test]
    fn it_should_end_the_eastmost_tile_of_a_global_region_at_pi() {
        let root = [-PI, -PI / 2., PI, PI / 2., 0., 1000.];
        for level in 1..=20 {
            let scale = 0.5f64.powi(level as i32);
            let east = coords(level, (1 << level) - 1, 0, 0);
            let [west, _, east, ..] = subdivide_region(root, scale, east, false);
            assert!(
                west < east && (east - PI).abs() < 1e-12,
                "level {level}: {west} {east}"
            );
        }
    }

    /// A tile at level `l` has the root's error over `2^l`, the root's
    /// refine and transform, and the contents its subtree makes available,
    /// at their template URIs with the template's group.
    /// standard: 3D Tiles 1.1 §Implicit Tiling, Subdivision Rules, Template URIs
    #[test]
    fn it_should_derive_a_tile_from_the_implicit_root() {
        let json = serde_json::json!({
            "asset": { "version": "1.1" },
            "geometricError": 1000,
            "groups": [{ "class": "g" }],
            "root": {
                "boundingVolume": { "box": [0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8] },
                "geometricError": 100,
                "refine": "ADD",
                "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1],
                "contents": [
                    { "uri": "a/{level}/{x}/{y}.glb", "group": 0 },
                    { "uri": "b/{level}/{x}/{y}.cmpt" },
                    { "uri": "c/{level}/{x}/{y}.b3dm" }
                ],
                "implicitTiling": {
                    "subdivisionScheme": "QUADTREE",
                    "subtreeLevels": 3,
                    "availableLevels": 3,
                    "subtrees": { "uri": "s/{level}.{x}.{y}.subtree" }
                }
            }
        });
        let tileset = navara_parser::cesium3dtiles::tileset::Tileset::from_slice(
            &serde_json::to_vec(&json).unwrap(),
        )
        .unwrap();
        let scope = TilesetMetadataScope::new(&tileset);
        let placeholder = Cesium3dTileContent::new(&tileset.root, None, &scope);
        let implicit = placeholder.implicit.as_ref().unwrap();
        // Contents a and c everywhere, b (unsupported) too.
        let subtree = Subtree {
            tiles: Availability::Constant(true),
            contents: vec![
                Availability::Constant(true),
                Availability::Constant(true),
                Availability::Constant(true),
            ],
            child_subtrees: Availability::Constant(false),
        };
        let at = coords(2, 3, 1, 0);
        let subtree_ref = SubtreeRef {
            key: Entity::from_raw_u32(1).unwrap(),
            root: TileCoords::ROOT,
        };
        let tile = implicit.root.tile(at, subtree_ref, &subtree);
        assert_eq!(tile.geometric_error, 25.);
        assert!(matches!(tile.refine, Refine::Add));
        assert_eq!(tile.transform, placeholder.transform);
        let uris: Vec<_> = tile.contents.iter().map(|s| s.uri.as_str()).collect();
        assert_eq!(uris, ["a/2/3/1.glb", "c/2/3/1.b3dm"]);
        assert!(
            tile.contents[0]
                .metadata
                .as_deref()
                .unwrap()
                .contains("\"group\"")
        );
        assert!(tile.contents[1].metadata.is_none());
        // Only `b`, a cmpt, at this tile: its content is skipped.
        let only_b = Subtree {
            contents: vec![
                Availability::Constant(false),
                Availability::Constant(true),
                Availability::Constant(false),
            ],
            ..subtree.clone()
        };
        let skipped = implicit.root.tile(at, subtree_ref, &only_b);
        assert!(skipped.contents.is_empty() && skipped.skipped_content);
        assert!(!tile.skipped_content);
        let child_placeholder = implicit.root.placeholder(coords(3, 0, 0, 0));
        assert_eq!(child_placeholder.contents[0].uri, "s/3.0.0.subtree");
        assert_eq!(child_placeholder.geometric_error, 12.5);
    }
}

/// Cases ported from the CesiumJS spec (Apache-2.0), with their inputs and
/// expected values:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Specs/Scene/Implicit3DTileContentSpec.js>
/// Cases of what Navara does not do (S2, metadata semantics, releasing
/// tiles, argument checks) are not ported.
#[cfg(test)]
mod cesium_specs {
    use navara_parser::cesium3dtiles::implicit::Availability;

    use super::*;

    fn coords(level: u32, x: u32, y: u32, z: u32) -> TileCoords {
        TileCoords { level, x, y, z }
    }

    fn assert_close(actual: &[f64], expected: &[f64], epsilon: f64) {
        for (a, e) in actual.iter().zip(expected) {
            assert!((a - e).abs() <= epsilon, "{actual:?} != {expected:?}");
        }
    }

    /// `deriveBoundingBox(box, level, x, y, z)`.
    fn derive_box(box_: [f64; 12], level: u32, x: u32, y: u32, z: Option<u32>) -> [f64; 12] {
        let at = coords(level, x, y, z.unwrap_or(0));
        subdivide_box(box_, 0.5f64.powi(level as i32), at, z.is_some())
    }

    /// `deriveBoundingRegion(region, level, x, y, z)`.
    fn derive_region(region: [f64; 6], level: u32, x: u32, y: u32, z: Option<u32>) -> [f64; 6] {
        let at = coords(level, x, y, z.unwrap_or(0));
        subdivide_region(region, 0.5f64.powi(level as i32), at, z.is_some())
    }

    /// `_deriveBoundingBox`: "subdivides like a quadtree if z is not
    /// given", "subdivides like an octree if z is given" and "handles
    /// rotation and non-uniform scaling correctly".
    #[test]
    fn it_should_derive_bounding_boxes() {
        let tile = [1., 3., 0., 4., 0., 0., 0., 2., 0., 0., 0., 1.];
        assert_eq!(
            derive_box(tile, 2, 1, 0, None),
            [0., 1.5, 0., 1., 0., 0., 0., 0.5, 0., 0., 0., 1.]
        );
        assert_eq!(
            derive_box(tile, 2, 1, 0, Some(2)),
            [0., 1.5, 0.25, 1., 0., 0., 0., 0.5, 0., 0., 0., 0.25]
        );
        let rotated = [1., 2., 3., 0., 4., 0., 0., 0., 2., 1., 0., 0.];
        assert_eq!(
            derive_box(rotated, 2, 1, 0, Some(2)),
            [1.25, 1., 1.5, 0., 1., 0., 0., 0., 0.5, 0.25, 0., 0.]
        );
    }

    /// `_deriveBoundingRegion`: "subdivides like a quadtree if z is not
    /// given", "deriveVolume subdivides like an octree if z is given" and
    /// "handles the IDL", to `CesiumMath.EPSILON9`.
    #[test]
    fn it_should_derive_bounding_regions() {
        let degrees = |w: f64, s: f64, e: f64, n: f64, min, max| {
            [
                w.to_radians(),
                s.to_radians(),
                e.to_radians(),
                n.to_radians(),
                min,
                max,
            ]
        };
        let tile = degrees(-1., -2., 3., 2., 0., 20.);
        let quad = derive_region(tile, 2, 1, 3, None);
        assert_close(&quad, &degrees(0., 1., 1., 2., 0., 20.), 1e-9);
        let oct = derive_region(tile, 2, 1, 3, Some(2));
        assert_close(&oct, &degrees(0., 1., 1., 2., 10., 15.), 1e-9);
        let idl = degrees(90., -45., -90., 45., 0., 20.);
        let child = derive_region(idl, 1, 1, 0, None);
        assert_close(&child, &degrees(180., -45., -90., 0., 0., 20.), 1e-9);
    }

    /// "templates content URIs for each tile with content", "divides the
    /// geometricError by 2 for each level of the tree" and "propagates
    /// transform", on the spec's tile and subtree (tiles `11010`, contents
    /// `01010`, child subtrees `1111000011110000`).
    #[test]
    fn it_should_derive_tiles_of_the_spec_subtree() {
        let json = serde_json::json!({
            "asset": { "version": "1.1" },
            "geometricError": 1000,
            "root": {
                "geometricError": 800,
                "refine": "ADD",
                "boundingVolume": { "box": [0, 0, 0, 256, 0, 0, 0, 256, 0, 0, 0, 256] },
                "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1],
                "content": { "uri": "https://example.com/{level}/{x}/{y}.b3dm" },
                "implicitTiling": {
                    "subdivisionScheme": "QUADTREE",
                    "subtreeLevels": 2,
                    "availableLevels": 2,
                    "subtrees": { "uri": "https://example.com/{level}/{x}/{y}.subtree" }
                }
            }
        });
        let tileset = navara_parser::cesium3dtiles::tileset::Tileset::from_slice(
            &serde_json::to_vec(&json).unwrap(),
        )
        .unwrap();
        let scope = TilesetMetadataScope::new(&tileset);
        let placeholder = Cesium3dTileContent::new(&tileset.root, None, &scope);
        let implicit = placeholder.implicit.as_ref().unwrap();
        // The bits of the spec's descriptors, the first the lowest.
        let subtree = Subtree {
            tiles: Availability::Bitstream([0b0_1011].into()),
            contents: vec![Availability::Bitstream([0b0_1010].into())],
            child_subtrees: Availability::Bitstream([0b1111, 0b1111].into()),
        };
        let subtree_ref = SubtreeRef {
            key: Entity::from_raw_u32(1).unwrap(),
            root: TileCoords::ROOT,
        };
        // Preorder over levels 0 and 1, as `gatherTilesPreorder`.
        let root = implicit.root.tile(TileCoords::ROOT, subtree_ref, &subtree);
        let mut tiles = vec![(TileCoords::ROOT, root)];
        let mut placeholders = vec![];
        for child in implicit_children(tiles[0].1.implicit.as_ref().unwrap(), subtree_ref, &subtree)
        {
            let tile = implicit.root.tile(child.coords, subtree_ref, &subtree);
            for grandchild in
                implicit_children(tile.implicit.as_ref().unwrap(), subtree_ref, &subtree)
            {
                assert!(grandchild.subtree.is_none());
                placeholders.push(implicit.root.placeholder(grandchild.coords));
            }
            tiles.push((child.coords, tile));
        }
        let at: Vec<_> = tiles.iter().map(|(c, _)| (c.level, c.x, c.y)).collect();
        assert_eq!(at, [(0, 0, 0), (1, 0, 0), (1, 0, 1)]);
        let uris: Vec<_> = tiles
            .iter()
            .map(|(_, t)| t.contents.first().map(|s| s.uri.as_str()))
            .collect();
        assert_eq!(
            uris,
            [
                None,
                Some("https://example.com/1/0/0.b3dm"),
                Some("https://example.com/1/0/1.b3dm")
            ]
        );
        for tile in tiles.iter().map(|(_, t)| t).chain(&placeholders) {
            let level = tile.implicit.as_ref().unwrap().coords.level;
            assert_eq!(tile.geometric_error, 800. / 2f64.powi(level as i32));
            assert_eq!(tile.transform, placeholder.transform);
        }
        assert_eq!(placeholders.len(), 8);
    }
}
