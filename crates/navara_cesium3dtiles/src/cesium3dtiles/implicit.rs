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

    fn assert_close(actual: &[f64], expected: &[f64]) {
        for (a, e) in actual.iter().zip(expected) {
            assert!((a - e).abs() < 1e-12, "{actual:?} != {expected:?}");
        }
    }

    /// standard: 3D Tiles 1.1 §Implicit Tiling, Subdivision Rules
    #[test]
    fn it_should_subdivide_a_region_by_level() {
        let root = [-PI, -PI / 2., PI, PI / 2., 0., 1000.];
        let quad = subdivide_region(root, 0.25, coords(2, 1, 3, 0), false);
        assert_close(&quad, &[-PI / 2., PI / 4., 0., PI / 2., 0., 1000.]);
        let oct = subdivide_region(root, 0.25, coords(2, 1, 3, 2), true);
        assert_close(&oct, &[-PI / 2., PI / 4., 0., PI / 2., 500., 750.]);
        assert_eq!(subdivide_region(root, 1., TileCoords::ROOT, true), root);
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

    #[test]
    fn it_should_subdivide_a_region_across_the_antimeridian() {
        let root = [3., 0., -3., 0.1, 0., 10.];
        let width = (2. * PI - 6.) / 2.;
        let [west, _, east, ..] = subdivide_region(root, 0.5, coords(1, 1, 0, 0), false);
        assert_close(&[west, east], &[wrap_longitude(3. + width), -3.]);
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

    /// standard: 3D Tiles 1.1 §Implicit Tiling, Subdivision Rules
    #[test]
    fn it_should_subdivide_a_box_by_level() {
        // Centered at (1, 2, 3), half axes 4, 6 and 8 along x, y and z.
        let root = [1., 2., 3., 4., 0., 0., 0., 6., 0., 0., 0., 8.];
        let quad = subdivide_box(root, 0.5, coords(1, 1, 0, 0), false);
        assert_close(&quad, &[3., -1., 3., 2., 0., 0., 0., 3., 0., 0., 0., 8.]);
        let oct = subdivide_box(root, 0.25, coords(2, 0, 3, 1), true);
        assert_close(&oct, &[-2., 6.5, 1., 1., 0., 0., 0., 1.5, 0., 0., 0., 2.]);
    }
}
