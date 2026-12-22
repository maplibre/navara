//! Tile Selection and Traversal Module
//!
//! This module implements the core tile selection algorithm for Cesium 3D Tiles.
//! It determines which tiles should be rendered based on camera position, frustum,
//! and screen-space error (SSE) calculations.
//!
//! # Traversal Algorithm
//!
//! The traversal uses a two-phase approach:
//!
//! 1. **Mark Leaves Phase** ([`mark_leaves`]): Recursively traverses the tile tree,
//!    calculating SSE and determining which tiles are "leaves" (should be rendered).
//!
//! 2. **Mark Rendered Tiles Phase** ([`mark_rendered_tiles`]): Walks the tree again,
//!    spawning/updating `RenderedCesium3dTileContent` entities for selected tiles
//!    and requesting data for tiles that need loading.
//!
//! # Refinement Strategies
//!
//! The algorithm supports two refinement strategies from 3D Tiles spec:
//!
//! - **REPLACE**: Parent tile is replaced by children when they're all ready.
//!   The parent remains visible until all children are loaded.
//!
//! - **ADD**: Children are added on top of parent (additive refinement).
//!   Both parent and children can be visible simultaneously.
//!
//! # Screen-Space Error (SSE)
//!
//! SSE is calculated as:
//! ```text
//! sse = geometric_error / (distance * sse_denominator / window_height)
//! ```
//!
//! `window_height` is in CSS pixels, so `max_sse` means the same detail at
//! any device pixel ratio (as in `Tile::calc_sse`).
//!
//! When SSE > max_sse, the tile needs more detail (traverse to children).
//! When SSE <= max_sse, the tile is sufficient detail (render this tile).
//!
//! # Continuous Traversal Across Nested Tilesets
//!
//! When a tile's content is a nested `tileset.json`, its parsed metadata is
//! cached in [`Cesium3dTilesNestedTreeMap`] keyed by the tile's
//! `data_requester_id`. During traversal a JSON tile whose tileset has loaded
//! acts as a transparent grouping node: its `tile_meta.children` is replaced
//! by a single synthetic child built from the loaded tileset's root tile, and
//! recursion proceeds normally. Runtime state for the nested tiles lives
//! inline as `tile.children` of the JSON parent.

use std::sync::Arc;

use bevy_ecs::{
    entity::Entity,
    system::{Commands, Query, ResMut},
};

use navara_buffer_store::BufferStore;
use navara_camera::CameraFrustum;
use navara_component::{Deleted, Priority};
use navara_data_requester::DataRequesterStatus;
use navara_feature_component::{
    id::FeatureId, model::TileContentMetadata, render::RenderableFeature,
};
use navara_fog::{DynamicSseTerm, Fog};
use navara_math::Vec3;
use navara_memory::SseDegrade;
use navara_parser::cesium3dtiles::{implicit::Subtree, tileset::Refine};
use navara_window::Window;
use smallvec::SmallVec;
use url::Url;

use crate::{
    Cesium3dTilesNestedTreeMap, Cesium3dTilesRetentionPool, RenderedCesium3dTileContent,
    TileOrderByDistance, b3dm::RenderedCesium3dTileContentB3dmMarker,
    glb::RenderedCesium3dTileContentGlbMarker,
    gltf_features::RenderedCesium3dTileContentGltfFeaturesMarker,
    i3dm::RenderedCesium3dTileContentI3dmMarker, pnts::RenderedCesium3dTileContentPntsMarker,
};

use super::{
    Cesium3dTileContent, Cesium3dTileContentMetadata, Cesium3dTilesTree, ContentKind, ContentSlot,
    ImplicitRoot, SubtreeRef, TilesetMetadataScope,
    implicit::{ImplicitChild, implicit_children},
    request_nested_tileset, request_subtree, request_tile_content,
    types::Cesium3dTileContentRequesterQuery,
};

/// Result of traversing a single tile in the tree.
///
/// This enum indicates what happened during the traversal of a tile,
/// which affects how parent tiles handle their visibility.
#[derive(Debug, Clone, Copy)]
pub enum TraversalResult {
    /// This tile was selected for rendering (it's a leaf node).
    /// The tile meets SSE requirements or has no suitable children.
    Selected,
    /// This tile's children were selected instead (REPLACE refinement).
    /// All children are loaded and ready, so parent can be hidden.
    ChildrenSelected,
}

/// Entry point for tile selection algorithm.
///
/// Drives [`mark_leaves`] and [`mark_rendered_tiles`] for one root tree.
/// Nested tilesets are descended in-line via the
/// [`Cesium3dTilesNestedTreeMap`] pivot inside both phases.
pub fn select_tiles(
    commands: &mut Commands,
    buf: &mut ResMut<BufferStore>,
    nested_map: &mut ResMut<Cesium3dTilesNestedTreeMap>,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    frame: &Frame,
    tree: &mut Cesium3dTilesTree,
    root_meta: &Cesium3dTileContentMetadata,
) {
    let Cesium3dTilesTree {
        layer_id,
        base_url,
        root,
        max_sse,
        is_v1_1,
        scope,
        ..
    } = tree;
    let selection = Selection {
        frame,
        max_sse: *max_sse,
        dynamic_sse: frame.dynamic_sse.for_max_sse(*max_sse as f64),
        scope,
    };
    let tileset = TilesetRef {
        base_url,
        is_v1_1: *is_v1_1,
    };
    let traversal_result = mark_leaves(
        &selection,
        nested_map.as_ref(),
        rendered_tiles,
        tileset,
        Some(root_meta),
        root,
        FromParent {
            // The root tile has no parent.
            geometric_error: f64::MAX,
            is_ancestor_activated: false,
            meets_sse_ancestors: false,
        },
    );

    if matches!(traversal_result, TraversalResult::Selected) {
        root.state.leaf = true;
    }

    let loading = Loading {
        layer_id: *layer_id,
        requesters: frame.requesters,
        pool: frame.pool,
    };
    mark_rendered_tiles(
        &loading,
        commands,
        buf,
        nested_map,
        rendered_tiles,
        Above {
            tileset,
            hidden: false,
            replaces: false,
        },
        root,
    );
}

/// What the traversal reads in one frame, the same for every tree.
pub struct Frame<'a, 'w, 's> {
    pub camera_position: Vec3,
    pub frustum: &'a CameraFrustum,
    pub window: &'a Window,
    pub fog: &'a Fog,
    pub dynamic_sse: DynamicSseTerm,
    pub degrade: SseDegrade,
    pub requesters: &'a Cesium3dTileContentRequesterQuery<'static, 'w, 's>,
    pub features: &'a Query<'w, 's, &'static FeatureId>,
    pub renderable_features: &'a Query<'w, 's, &'static RenderableFeature>,
    pub pool: &'a Cesium3dTilesRetentionPool,
}

/// What [`mark_leaves`] reads, the same for every tile of a tree.
struct Selection<'a, 'w, 's> {
    frame: &'a Frame<'a, 'w, 's>,
    max_sse: f32,
    /// The frame's term, rescaled for `max_sse`.
    dynamic_sse: DynamicSseTerm,
    scope: &'a TilesetMetadataScope,
}

/// What [`mark_rendered_tiles`] reads, the same for every tile of a tree.
struct Loading<'a, 'w, 's> {
    layer_id: Entity,
    requesters: &'a Cesium3dTileContentRequesterQuery<'static, 'w, 's>,
    pool: &'a Cesium3dTilesRetentionPool,
}

/// What a tile's selection takes from its parent's.
#[derive(Clone, Copy)]
struct FromParent {
    geometric_error: f64,
    is_ancestor_activated: bool,
    meets_sse_ancestors: bool,
}

/// The tileset a tile belongs to.
#[derive(Clone, Copy)]
struct TilesetRef<'a> {
    /// Base of the tile's relative content URIs.
    base_url: &'a Arc<Url>,
    is_v1_1: bool,
}

/// What [`mark_rendered_tiles`] takes from the tile above.
#[derive(Clone, Copy)]
struct Above<'a> {
    tileset: TilesetRef<'a>,
    /// A REPLACE tile above is drawn in place of this one, or one above is
    /// built hidden for that reason: this one is built hidden too, as
    /// CesiumJS loads the children of a tile that waits for them without
    /// selecting them.
    hidden: bool,
    /// The tile above refines by REPLACE, so it waits for this one.
    replaces: bool,
}

/// The tiles under a tile, and the tileset they belong to.
struct Children<'a> {
    source: ChildSource<'a>,
    tileset: TilesetRef<'a>,
}

// Built on the stack for one tile's children: boxing the larger variant
// would allocate per tile and frame.
#[allow(clippy::large_enum_variant)]
enum ChildSource<'a> {
    /// Tiles of a tileset JSON.
    Json(&'a [Cesium3dTileContentMetadata]),
    /// Tiles of an implicit tree, those of a subtree with the subtree's
    /// availability.
    Implicit {
        tiles: SmallVec<[ImplicitChild; 8]>,
        root: Arc<ImplicitRoot>,
        subtree: Option<&'a Subtree>,
    },
}

impl<'a> Children<'a> {
    fn len(&self) -> usize {
        match &self.source {
            ChildSource::Json(tiles) => tiles.len(),
            ChildSource::Implicit { tiles, .. } => tiles.len(),
        }
    }

    /// The tileset JSON of the `i`-th child; `None` for an implicit one.
    fn meta(&self, i: usize) -> Option<&'a Cesium3dTileContentMetadata> {
        match &self.source {
            ChildSource::Json(tiles) => tiles.get(i),
            ChildSource::Implicit { .. } => None,
        }
    }

    /// The runtime tile of the `i`-th child of `parent`.
    fn make(
        &self,
        i: usize,
        parent: &Cesium3dTileContent,
        scope: &TilesetMetadataScope,
    ) -> Cesium3dTileContent {
        match &self.source {
            ChildSource::Json(tiles) => Cesium3dTileContent::new(&tiles[i], Some(parent), scope),
            ChildSource::Implicit {
                tiles,
                root,
                subtree,
            } => match (tiles[i].subtree, subtree) {
                (Some(subtree_ref), Some(subtree)) => {
                    root.tile(tiles[i].coords, subtree_ref, subtree)
                }
                _ => root.placeholder(tiles[i].coords),
            },
        }
    }
}

/// The children of `tile`: the root of its nested tileset once loaded, which
/// makes the traversal continue across the tileset boundary; in an implicit
/// tree, the tiles its loaded subtree makes available under it; or else
/// `own`, its children in the tileset JSON.
fn children_of<'a>(
    tile: &Cesium3dTileContent,
    own: &'a [Cesium3dTileContentMetadata],
    nested_map: &'a Cesium3dTilesNestedTreeMap,
    tileset: TilesetRef<'a>,
) -> Children<'a> {
    if let Some(sub) = tile
        .tileset_requester_id()
        .and_then(|id| nested_map.get(&id))
    {
        return Children {
            source: ChildSource::Json(std::slice::from_ref(&sub.metadata.root)),
            tileset: TilesetRef {
                base_url: &sub.base_url,
                is_v1_1: sub.is_v1_1,
            },
        };
    }
    let Some(implicit) = &tile.implicit else {
        return Children {
            source: ChildSource::Json(own),
            tileset,
        };
    };
    let subtree_ref = match implicit.subtree {
        Some(subtree_ref) => Some(subtree_ref),
        // A placeholder: its subtree, rooted at the same coordinates.
        None => tile.subtree_requester_id().map(|key| SubtreeRef {
            key,
            root: implicit.coords,
        }),
    };
    let subtree = subtree_ref.and_then(|r| nested_map.subtree(&r.key).map(|s| (r, s)));
    let tiles = match (implicit.subtree, subtree) {
        (_, None) => SmallVec::new(),
        // The placeholder's only child is the subtree's root tile.
        (None, Some((subtree_ref, _))) => SmallVec::from_elem(
            ImplicitChild {
                coords: implicit.coords,
                subtree: Some(subtree_ref),
            },
            1,
        ),
        (Some(_), Some((subtree_ref, subtree))) => {
            implicit_children(implicit, subtree_ref, subtree)
        }
    };
    Children {
        source: ChildSource::Implicit {
            tiles,
            root: Arc::clone(&implicit.root),
            subtree: subtree.map(|(_, s)| s),
        },
        tileset,
    }
}

/// Recursively marks tiles as leaves (to be rendered) based on SSE calculations.
///
/// This is the first phase of the traversal algorithm. It determines which tiles
/// in the hierarchy should be rendered by calculating screen-space error and
/// checking against the threshold.
///
/// # Algorithm
///
/// For each tile:
/// 1. Reset tile state from previous frame
/// 2. Check frustum visibility
/// 3. Calculate distance and SSE
/// 4. If SSE <= max_sse, mark as leaf (Selected)
/// 5. If SSE > max_sse and has children, recurse into children
/// 6. Handle REPLACE vs ADD refinement
///
/// # JSON-tile pivot
///
/// When this tile is a non-renderable JSON tile whose nested tileset has
/// finished loading (i.e. its `data_requester_id` is a key in
/// [`Cesium3dTilesNestedTreeMap`]), the children iteration uses the loaded
/// tileset's root tile as a single synthetic child instead of the empty
/// `tile_meta.children`. This is what makes traversal continuous across the
/// nested-tileset boundary.
fn mark_leaves(
    selection: &Selection,
    nested_map: &Cesium3dTilesNestedTreeMap,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    tileset: TilesetRef,
    tile_meta: Option<&Cesium3dTileContentMetadata>,
    tile: &mut Cesium3dTileContent,
    from_parent: FromParent,
) -> TraversalResult {
    let &Selection {
        frame,
        max_sse,
        dynamic_sse,
        scope,
    } = selection;
    let &Frame {
        camera_position,
        frustum,
        window,
        fog,
        degrade,
        requesters,
        features,
        renderable_features,
        ..
    } = frame;
    let FromParent {
        geometric_error: parent_geometric_error,
        is_ancestor_activated,
        meets_sse_ancestors,
    } = from_parent;
    let were_children_loaded = tile.state.are_all_children_loaded;

    tile.reset_state();

    let within_frustum = matches!(
        &tile.bounding_volume,
        Some(bv) if frustum.intersection_with_bounding_volume(bv)
    );

    tile.state.is_visible = within_frustum;

    // Memory-pressure degrade: raise the effective threshold for far tiles
    // (computed from the f64 distance, before the f32 casts below).
    let mut effective_max_sse = max_sse as f64;
    let (distance_from_camera, sse) = match &tile.bounding_volume {
        Some(bv) => {
            // Tight bounding volumes (OBB for region/box) let us go back to
            // the standard point-to-volume Euclidean metric without the
            // off-axis ordering bias that an axis-aligned hull would have
            // produced. `.max(1.0)` only guards against the camera-inside-
            // volume case where distance collapses to 0.
            let distance_from_camera = bv.distance_to_point(camera_position).max(1.0);
            let mut sse = tile.geometric_error
                / (distance_from_camera * (frustum.sse_denominator / window.raw_height()));
            // Distance-weighted LOD fog relaxation, mirroring
            // `Tile::calc_sse`: far tiles tolerate a larger error and stay
            // coarser. Negative values simply always meet the threshold.
            if fog.enabled {
                sse -= navara_fog::fog(distance_from_camera, fog.density) * fog.sse_factor;
            }
            // Tilt-scaled relaxation for horizon views (no-op when disabled).
            // Ref: https://github.com/CesiumGS/cesium/blob/9e93c9b6aa44a8a490f5ed9aa175a7e92348aaa2/packages/engine/Source/Scene/Cesium3DTile.js#L950-L954
            sse -= dynamic_sse.relaxation(distance_from_camera);
            effective_max_sse = degrade.effective_max_sse(max_sse as f64, distance_from_camera);
            (distance_from_camera as f32, sse as f32)
        }
        None => (0., 0.),
    };

    tile.state.distance_from_camera = distance_from_camera;
    tile.state.sse = sse;

    let is_data_ready = if tile.is_renderable_content() {
        // Ready once every content is, so the contents appear together.
        tile.contents.iter().all(|slot| {
            slot.data_requester_id
                .and_then(|id| requesters.get(id).ok())
                .is_some_and(|(_, d)| matches!(d.status, DataRequesterStatus::Success))
        })
    } else {
        // A placeholder is "data ready" the moment its tileset or subtree is in the map.
        tile.tileset_requester_id()
            .is_some_and(|id| nested_map.contains(&id))
            || tile
                .subtree_requester_id()
                .is_some_and(|id| nested_map.subtree(&id).is_some())
    };

    tile.state.is_data_loaded = is_data_ready;
    tile.state.touched = true;
    let meets_sse = (sse as f64) <= effective_max_sse;

    let can_unconditionally_refine = tile.is_placeholder()
        || (matches!(tile.refine, Refine::Replace)
            && (tile.skipped_content || parent_geometric_error < tile.geometric_error));

    if !within_frustum && !can_unconditionally_refine {
        // To avoid showing an unexpected parent tile, select the direct culled tile.
        return TraversalResult::Selected;
    }

    if meets_sse && !can_unconditionally_refine && !were_children_loaded {
        return TraversalResult::Selected;
    }

    // An empty tile has nothing to wait for before it stands in for its
    // children; one whose content is skipped never stands in for them. One
    // with content stands in once rendered, as it is built hidden until then.
    let is_activated = (tile.is_empty() && !tile.skipped_content)
        || tile.is_rendered(rendered_tiles, features, renderable_features);
    let is_placeholder = tile.is_placeholder();
    // The parent of a subtree's root tile is the tile above the
    // placeholder: the placeholder's own volume and error are computed, and
    // the metadata may give the root tile, and the tile above, others.
    let from_parent = if tile.subtree_requester_id().is_some() {
        FromParent {
            geometric_error: tile.geometric_error.max(parent_geometric_error),
            is_ancestor_activated,
            meets_sse_ancestors,
        }
    } else {
        FromParent {
            geometric_error: tile.geometric_error,
            is_ancestor_activated: if meets_sse_ancestors {
                is_ancestor_activated
            } else {
                is_activated
            },
            meets_sse_ancestors: meets_sse,
        }
    };

    let children = children_of(
        tile,
        tile_meta
            .and_then(|meta| meta.children.as_deref())
            .unwrap_or(&[]),
        nested_map,
        tileset,
    );

    // If the children are rendered to fill the parent, the parent tile replaces them when it is ready.
    let hide_children =
        (meets_sse && is_activated) || (meets_sse_ancestors && is_ancestor_activated);

    if children.len() > 0 {
        if tile.children.is_none() {
            tile.children = Some(Vec::with_capacity(children.len()));
        }

        let mut all_children_rendered = true;
        let mut any_child_in_frustum = false;
        let mut any_child_within_frustum = false;
        for i in 0..children.len() {
            match tile.children.as_ref().unwrap().get(i) {
                Some(_) => {}
                None => {
                    let c = children.make(i, tile, scope);
                    let tile_children = tile.children.as_mut().unwrap();
                    tile_children.push(c);
                }
            };

            let tile_children = tile.children.as_mut().unwrap();
            let child_tile = tile_children.get_mut(i).unwrap();

            let result = mark_leaves(
                selection,
                nested_map,
                rendered_tiles,
                children.tileset,
                children.meta(i),
                child_tile,
                from_parent,
            );
            any_child_within_frustum |= child_tile.state.is_visible;
            match result {
                TraversalResult::Selected => {
                    if hide_children {
                        child_tile.state.leaf = false;
                        child_tile.state.is_visible = false;
                        all_children_rendered = false;
                    } else {
                        any_child_in_frustum = true;
                        child_tile.state.leaf = true;
                    }

                    if child_tile.is_renderable_content()
                        && !child_tile.is_rendered(rendered_tiles, features, renderable_features)
                    {
                        all_children_rendered = false;
                    }
                }
                TraversalResult::ChildrenSelected => {
                    any_child_in_frustum = true;
                }
            }
            // A child without content holds back no refinement; a placeholder
            // or a child whose content is skipped does until what stands in
            // for it is drawn.
            if child_tile.is_placeholder() || child_tile.skipped_content {
                let child_stands_in =
                    stands_in(child_tile, rendered_tiles, features, renderable_features);
                #[cfg(test)]
                assert_eq!(
                    child_stands_in,
                    stands_in_recomputed(child_tile, rendered_tiles, features, renderable_features),
                    "a kept stands_in answer is stale"
                );
                all_children_rendered &= child_stands_in;
            }
        }

        // A placeholder is in view where its subtree's root tile is: the
        // metadata may give the root a volume other than the one computed
        // for the placeholder. As in CesiumJS:
        // https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetTraversal.js#L213-L222
        if tile.subtree_requester_id().is_some() {
            tile.state.is_visible = any_child_within_frustum;
        }

        // For REPLACE refinement, preload culled siblings when any sibling is in frustum.
        if matches!(tile.refine, Refine::Replace)
            && any_child_in_frustum
            && let Some(children) = &mut tile.children
            && !were_children_loaded
        {
            for child in children.iter_mut() {
                mark_for_preload(child);
            }
        }

        // Children stand in for the tile only where one is in view, as in
        // CesiumJS; a placeholder is gone through whatever is in view:
        // https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L147-L149
        if !any_child_within_frustum && !is_placeholder {
            all_children_rendered = false;
        }
        tile.state.are_all_children_loaded = all_children_rendered;

        if matches!(tile.refine, Refine::Add) {
            return TraversalResult::Selected;
        }

        if matches!(tile.refine, Refine::Replace) && all_children_rendered {
            // Load this tile, hidden, to replace the children drawn in its place.
            if meets_sse && were_children_loaded {
                tile.state.leaf = true;
                tile.state.hidden = true;
            }
            tile.state.refined = true;
            return TraversalResult::ChildrenSelected;
        }
    }

    TraversalResult::Selected
}

/// Whether what stands in for `tile`, which has no content to draw, is
/// drawn this frame, as CesiumJS's empty traversal decides it: the nearest
/// contents under it, through the tiles without content this frame reached,
/// are drawn, or their children are drawn in their place. The latter
/// departs from CesiumJS, which loads a REPLACE tile that refines and waits
/// until that content is loaded
/// (<https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L206-L231>):
/// Navara does not fetch the content of a tile that refines past its
/// error, so it counts the children drawn in its place, as it does for a
/// child of the tile that waits. A placeholder whose tileset or subtree has not loaded
/// holds back; a tile this frame did not reach holds back nothing, since
/// nothing fetches it. Visibility does not matter.
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L247-L289>
///
/// `mark_leaves` asks this of a placeholder child, or a child whose content
/// is skipped, once the child's subtree is traversed. The answer for a tile
/// without content is kept in its state until the state is reset, so a tile
/// is gone through once a frame however many tiles without content are
/// above it.
fn stands_in(
    tile: &mut Cesium3dTileContent,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    features: &Query<&FeatureId>,
    renderable_features: &Query<&RenderableFeature>,
) -> bool {
    if !tile.state.touched {
        return true;
    }
    // A content stands in once rendered, or once its children are drawn in
    // its place, as for a child of the tile that waits.
    if tile.is_renderable_content() {
        return tile.state.refined
            || tile.is_rendered(rendered_tiles, features, renderable_features);
    }
    if let Some(stands_in) = tile.state.stands_in {
        return stands_in;
    }
    let is_placeholder = tile.is_placeholder();
    let is_data_loaded = tile.state.is_data_loaded;
    // A tile without content that meets its error leaves its children
    // unreached, and so holds back nothing.
    let children = tile.children.as_deref_mut().unwrap_or(&mut []);
    // Children kept from before its tileset or subtree was released are
    // not loaded this frame.
    let result = if is_placeholder && (!is_data_loaded || children.is_empty()) {
        false
    } else {
        children
            .iter_mut()
            .all(|child| stands_in(child, rendered_tiles, features, renderable_features))
    };
    tile.state.stands_in = Some(result);
    result
}

/// [`stands_in`] without the kept answers, as the oracle the kept answers
/// are checked against under test.
#[cfg(test)]
fn stands_in_recomputed(
    tile: &Cesium3dTileContent,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    features: &Query<&FeatureId>,
    renderable_features: &Query<&RenderableFeature>,
) -> bool {
    if !tile.state.touched {
        return true;
    }
    if tile.is_renderable_content() {
        return tile.state.refined
            || tile.is_rendered(rendered_tiles, features, renderable_features);
    }
    let children = tile.children.as_deref().unwrap_or(&[]);
    if tile.is_placeholder() && (!tile.state.is_data_loaded || children.is_empty()) {
        return false;
    }
    children
        .iter()
        .all(|child| stands_in_recomputed(child, rendered_tiles, features, renderable_features))
}

/// Marks a culled-but-touched sibling as a leaf so it is preloaded/rendered
/// alongside its in-frustum siblings (smooth REPLACE-refinement transitions).
///
/// Non-renderable JSON tiles have no geometry, so the mark must descend into
/// their synthetic-pivot subtree until it reaches the first renderable layer.
/// The recursion terminates at renderable tiles, at tiles with no children
/// (e.g. a JSON tile whose tileset hasn't been loaded yet), or at any tile
/// the current frame's traversal didn't visit (`!touched`).
fn mark_for_preload(tile: &mut Cesium3dTileContent) {
    if !tile.state.touched || tile.state.is_visible {
        return;
    }

    if !tile.is_renderable_content()
        && let Some(children) = tile.children.as_mut()
    {
        for child in children.iter_mut() {
            mark_for_preload(child);
        }
    } else {
        tile.state.leaf = true;
        tile.state.is_visible = true;
    }
}

/// Second phase: spawns/updates rendered tile entities and requests tile data.
///
/// After [`mark_leaves`] determines which tiles should be rendered, this function
/// walks the tree and:
/// 1. Spawns [`RenderedCesium3dTileContent`] entities for visible leaf tiles
/// 2. Updates visibility state for existing rendered tiles
/// 3. Requests data for tiles that need loading
/// 4. Cleans up resources for tiles that are no longer needed
///
/// The same JSON-tile pivot used in [`mark_leaves`] applies here: when this
/// tile is a JSON tile with a loaded nested tileset, the children iterated
/// below are the synthetic single-element list rooted at the loaded
/// tileset's root.
///
/// Returns whether this tile's subtree still holds an *active* rendered-tile
/// entity — one that is visible, touched (in-frustum, or a REPLACE parent
/// mid-refinement), OR retained in the memory-budget pool. Pooled descendants
/// count as active so the subtree (and every `rendered_tile_id` link down to
/// them) is kept resident: a pan-back then reactivates the pooled tiles in
/// place without re-parsing the subtree or refetching content — the retention
/// pool's core guarantee. Only a subtree with NO visible/touched/pooled
/// rendered entity is pruned, so pruning never orphans a pool entry.
fn mark_rendered_tiles(
    loading: &Loading,
    commands: &mut Commands,
    buf: &mut ResMut<BufferStore>,
    nested_map: &mut Cesium3dTilesNestedTreeMap,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    above: Above,
    tile: &mut Cesium3dTileContent,
) -> bool {
    let &Loading {
        layer_id,
        requesters,
        pool,
    } = loading;
    let Above {
        tileset,
        hidden,
        replaces,
    } = above;
    let TilesetRef { base_url, is_v1_1 } = tileset;
    let touched_last_frame = tile.state.touched_last_frame;
    tile.state.touched_last_frame = tile.state.touched;

    let state = &tile.state;

    let touched = state.touched || touched_last_frame;
    let leaf = state.leaf;

    let mut is_rendered = touched && state.is_rendered_last_frame;

    let priority = Priority::High;

    // Drawn in place of the tiles under it, whether loaded yet or not.
    let drawn_in_place = leaf
        && state.is_visible
        && !state.hidden
        && tile.is_renderable_content()
        && matches!(tile.refine, Refine::Replace);

    if tile.is_renderable_content() {
        if touched && leaf {
            if state.is_data_loaded {
                let hidden = hidden || state.hidden;
                let is_visible = state.is_visible && !hidden;
                update_or_spawn_rendered_tile(
                    commands,
                    layer_id,
                    rendered_tiles,
                    tile,
                    Built {
                        spawn: state.is_visible,
                        visible: is_visible,
                        // Kept until drawn, and while a REPLACE parent
                        // waits for it, whatever its refine, as CesiumJS
                        // touches the culled children of a REPLACE tile.
                        keep: hidden
                            || (touched && (replaces || matches!(tile.refine, Refine::Replace))),
                    },
                    is_v1_1,
                );
                if is_visible {
                    is_rendered = true;
                }
            } else if state.is_visible {
                request_tile_content(
                    commands, buf, base_url, tile, requesters, priority, is_v1_1, layer_id,
                );
            } else {
                toggle_rendered_tile_visible(rendered_tiles, tile, false, touched);
            }
        } else {
            toggle_rendered_tile_visible(rendered_tiles, tile, false, touched);
        }
    } else if touched && leaf {
        // A nested tileset or a subtree, once loaded, is descended into as
        // the children.
        request_nested_tileset(
            commands, buf, base_url, tile, requesters, nested_map, priority, layer_id,
        );
        request_subtree(
            commands, buf, base_url, tile, requesters, nested_map, priority, layer_id,
        );
    }

    // The tiles under this one are built hidden while it is drawn in their
    // place, as REPLACE asks, or built hidden itself. One that draws
    // nothing hides nothing: a content that failed, or whose URI does not
    // resolve so it is never requested, keeps the others from being built,
    // and one built without a model (its parse found none, and the model is
    // built once, when the content is spawned) draws nothing of its own.
    // Read after the request above, which gives each content its requester.
    let hides_children = hidden
        || (drawn_in_place
            && !(tile
                .contents
                .iter()
                .any(|slot| match slot.data_requester_id {
                    Some(id) => requesters
                        .get(id)
                        .is_ok_and(|(_, d)| matches!(d.status, DataRequesterStatus::Fail)),
                    None => true,
                })
                || tile.contents.iter().all(|slot| {
                    slot.rendered_tile_id
                        .and_then(|id| rendered_tiles.get(id).ok())
                        .is_some_and(|t| t.feature_id.is_none())
                })));

    if !touched {
        remove_resources_if_no_rendered_tile(commands, tile, rendered_tiles, nested_map, false);
    }

    tile.reset_state();
    tile.state.is_rendered_last_frame = is_rendered;

    let refine = tile.refine;
    // Owned, since the recursion below borrows `nested_map` mutably.
    let (child_base_url, child_is_v1_1) = {
        let children = children_of(tile, &[], nested_map, tileset);
        (
            Arc::clone(children.tileset.base_url),
            children.tileset.is_v1_1,
        )
    };

    // "Active" = this tile owns a rendered entity that is visible or touched
    // (in-frustum, or a REPLACE parent mid-refinement), OR is retained in the
    // memory-budget pool. Pooled entities MUST keep the subtree alive: pruning
    // `children` would sever their `rendered_tile_id` link and strand them as
    // unrevivable orphans (the pool purge keeps `!is_visible && !touched`
    // entries forever, so a revisit would re-parse and refetch the whole
    // subtree, and each pan cycle would leak one dead orphaned copy into the
    // budget). Keeping the subtree resident is exactly the retention pool's
    // guarantee: a pan-back reactivates in place without refetching.
    let self_active = tile.contents.iter().any(|slot| {
        slot.rendered_tile_id.is_some_and(|id| {
            rendered_tiles
                .get(id)
                .is_ok_and(|t| t.is_visible || t.touched)
                || pool.entries.contains_key(&id)
        })
    });

    let Some(children) = tile.children.as_mut() else {
        return self_active;
    };

    let mut children_active = false;
    for child_tile in children.iter_mut() {
        children_active |= mark_rendered_tiles(
            loading,
            commands,
            buf,
            nested_map,
            rendered_tiles,
            Above {
                tileset: TilesetRef {
                    base_url: &child_base_url,
                    is_v1_1: child_is_v1_1,
                },
                hidden: hides_children,
                replaces: matches!(refine, Refine::Replace),
            },
            child_tile,
        );
    }

    // Reset the reconstructable `children` runtime tree only once this tile is
    // out of touch AND its subtree holds no active rendered entity — where
    // "active" now includes pooled (retained) descendants (see `self_active`
    // above). A subtree that still owns any visible / touched / pooled rendered
    // tile is kept resident so its `rendered_tile_id` links survive: pruning it
    // would orphan those entities. Only a subtree with nothing rendered left is
    // dropped, so this can never strand a pool entry. The metadata is still
    // reclaimed for genuinely empty subtrees, and a revisit re-parses them from
    // the resident `tile_meta` / nested-tileset metadata.
    if !touched && !children_active {
        tile.state.are_all_children_loaded = false;
        tile.children = None;
        // Now that the tiles derived from it are gone.
        remove_resources_if_no_rendered_tile(commands, tile, rendered_tiles, nested_map, false);
    }

    self_active || children_active
}

/// Cleans up tile resources when no rendered tile exists.
///
/// Called when a tile is no longer touched during traversal. This function:
/// 1. Marks the data requester for deletion
/// 2. For nested JSON tiles, removes the cached metadata from
///    [`Cesium3dTilesNestedTreeMap`].
///
/// Runtime state for nested tiles (their `Cesium3dTileContent` subtree) is
/// stored as `tile.children` and is dropped by `mark_rendered_tiles` via its
/// out-of-touch prune (`!touched && !children_active`) — no extra work here.
///
/// A subtree is kept while the tile has children unless `with_children`:
/// the tiles derived from it name it by its key.
fn remove_resources_if_no_rendered_tile(
    commands: &mut Commands,
    tile: &mut Cesium3dTileContent,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    nested_map: &mut Cesium3dTilesNestedTreeMap,
    with_children: bool,
) {
    let has_children = tile.children.is_some();
    for slot in &mut tile.contents {
        if slot
            .rendered_tile_id
            .is_some_and(|id| rendered_tiles.contains(id))
            || (slot.kind == ContentKind::Subtree && has_children && !with_children)
        {
            continue;
        }
        let Some(data_requester_id) = slot.data_requester_id.take() else {
            continue;
        };
        let _ = commands
            .get_entity(data_requester_id)
            .as_mut()
            .map(|e| e.insert(Deleted));
        match slot.kind {
            ContentKind::Json => {
                let _ = nested_map.remove(&data_requester_id);
            }
            ContentKind::Subtree => {
                let _ = nested_map.remove_subtree(&data_requester_id);
            }
            _ => {}
        }
    }
}

/// Recursively marks all rendered tiles in a tree as invisible.
///
/// Used when an entire tile tree needs to be hidden, such as:
/// - Layer deletion
///
/// This triggers the cleanup chain:
/// 1. `is_visible = false` on rendered tiles
/// 2. `remove_invisible_rendered_tiles` system marks features as `Deleted`
/// 3. `remove_batched_feature` system cleans up buffers and batch table entries
///
/// Because nested-tile runtime state is stored as `tile.children`, the
/// recursion below already descends into nested tiles transparently.
pub fn mark_rendered_tiles_invisible(
    commands: &mut Commands,
    tile: &mut Cesium3dTileContent,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    nested_map: &mut Cesium3dTilesNestedTreeMap,
) {
    toggle_rendered_tile_visible(rendered_tiles, tile, false, false);
    remove_resources_if_no_rendered_tile(commands, tile, rendered_tiles, nested_map, true);

    let children = match &mut tile.children {
        Some(c) => c,
        None => return,
    };

    for child_tile in children {
        mark_rendered_tiles_invisible(commands, child_tile, rendered_tiles, nested_map);
    }
}

/// Toggles visibility of the existing rendered entities of a tile's contents.
///
/// # Parameters
/// - `visible`: New visibility state
/// - `touched`: Whether the tile is still being touched (for REPLACE refinement)
fn toggle_rendered_tile_visible(
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    tile: &Cesium3dTileContent,
    visible: bool,
    touched: bool,
) {
    // Keep touching if the refine type is `Replace`.
    let touched = matches!(tile.refine, Refine::Replace) && touched;
    for slot in &tile.contents {
        toggle_rendered_slot_visible(rendered_tiles, slot, visible, touched);
    }
}

/// Returns `true` if the content's rendered entity exists and was updated.
/// A `touched` entity is kept while not visible.
fn toggle_rendered_slot_visible(
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    slot: &ContentSlot,
    visible: bool,
    touched: bool,
) -> bool {
    let Some(mut t) = slot
        .rendered_tile_id
        .and_then(|id| rendered_tiles.get_mut(id).ok())
    else {
        return false;
    };
    // Skip the write when nothing changed: a `DerefMut` here marks the
    // component `Changed`, which re-triggers the traversal system every
    // frame even with a static camera.
    if t.is_visible != visible || t.touched != touched {
        t.is_visible = visible;
        t.touched = touched;
    }
    true
}

/// How [`update_or_spawn_rendered_tile`] leaves a tile's rendered entities.
#[derive(Clone, Copy)]
struct Built {
    /// Spawn the entities a content lacks.
    spawn: bool,
    visible: bool,
    /// Keep the entities while not visible.
    keep: bool,
}

/// Updates the existing rendered entity of each content or spawns a new one.
///
/// This is the main function for creating [`RenderedCesium3dTileContent`] entities.
/// For a content without an entity that should be visible, it spawns one
/// with the appropriate format marker:
///
/// - `.pnts` → [`RenderedCesium3dTileContentPntsMarker`] + [`Aabb`]
/// - `.b3dm` → [`RenderedCesium3dTileContentB3dmMarker`]
/// - `.i3dm` → [`RenderedCesium3dTileContentI3dmMarker`]
/// - `.glb`, `.gltf` → [`RenderedCesium3dTileContentGlbMarker`]
/// - `.glb`, `.gltf` 3D Tiles 1.1 → [`RenderedCesium3dTileContentGltfFeaturesMarker`] + [`Aabb`]
///
/// Every entity also gets a [`TileTransform`].
///
/// # Important
///
/// The spawned `RenderedCesium3dTileContent` entity triggers the corresponding
/// `construct_model_by_cesium3dtiles_layer` system via the `Added` query filter.
fn update_or_spawn_rendered_tile(
    commands: &mut Commands,
    layer_id: Entity,
    rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
    tile: &mut Cesium3dTileContent,
    built: Built,
    is_v1_1: bool,
) {
    let Built {
        spawn,
        visible,
        keep,
    } = built;
    for slot in &mut tile.contents {
        if toggle_rendered_slot_visible(rendered_tiles, slot, visible, keep) || !spawn {
            continue;
        }
        let mut entity = commands.spawn((
            TileOrderByDistance {
                distance_from_camera: tile.state.distance_from_camera,
                sse: tile.state.sse,
            },
            RenderedCesium3dTileContent {
                layer_id,
                feature_id: None,
                data_requester_id: slot.data_requester_id.unwrap(),
                is_visible: visible,
                touched: true,
            },
            super::TileTransform {
                transform: tile.transform,
            },
        ));
        let needs_aabb = match slot.kind {
            ContentKind::Pnts => {
                entity.insert(RenderedCesium3dTileContentPntsMarker);
                true
            }
            ContentKind::B3dm => {
                entity.insert(RenderedCesium3dTileContentB3dmMarker);
                false
            }
            ContentKind::I3dm => {
                entity.insert(RenderedCesium3dTileContentI3dmMarker);
                false
            }
            ContentKind::Glb | ContentKind::Gltf if is_v1_1 => {
                entity.insert(RenderedCesium3dTileContentGltfFeaturesMarker);
                true
            }
            _ => {
                entity.insert(RenderedCesium3dTileContentGlbMarker);
                false
            }
        };
        if needs_aabb && let Some(aabb) = tile.bounding_volume.as_ref() {
            entity.insert(aabb.clone());
        }
        if let Some(metadata) = &slot.metadata {
            entity.insert(TileContentMetadata(Arc::clone(metadata)));
        }
        slot.rendered_tile_id = Some(entity.id());
    }
}

#[cfg(test)]
mod prune_tests {
    use super::*;
    use crate::Cesium3dTilesNestedTreeMap;
    use bevy_app::App;
    use bevy_ecs::system::{ResMut, SystemState};
    use navara_math::Transform;
    use navara_parser::cesium3dtiles::tileset::Refine;

    /// A renderable tile node whose `rendered_tile_id` points at `rendered`.
    fn renderable_child(rendered: Entity) -> Cesium3dTileContent {
        Cesium3dTileContent {
            contents: smallvec::smallvec![ContentSlot {
                uri: "a.b3dm".to_string(),
                kind: ContentKind::B3dm,
                data_requester_id: None,
                rendered_tile_id: Some(rendered),
                metadata: None,
            }],
            children: None,
            refine: Refine::Replace,
            bounding_volume: None,
            transform: Transform::IDENTITY,
            geometric_error: 0.,
            implicit: None,
            skipped_content: false,
            state: Default::default(),
        }
    }

    /// An out-of-touch renderable parent holding a single `child`.
    fn untouched_parent(child: Cesium3dTileContent) -> Cesium3dTileContent {
        Cesium3dTileContent {
            contents: smallvec::smallvec![ContentSlot {
                uri: "p.b3dm".to_string(),
                kind: ContentKind::B3dm,
                data_requester_id: None,
                rendered_tile_id: None,
                metadata: None,
            }],
            children: Some(vec![child]),
            refine: Refine::Replace,
            bounding_volume: None,
            transform: Transform::IDENTITY,
            geometric_error: 0.,
            implicit: None,
            skipped_content: false,
            state: Default::default(),
        }
    }

    fn spawn_rendered(app: &mut App, is_visible: bool, touched: bool) -> Entity {
        let layer_id = app.world_mut().spawn_empty().id();
        let data_requester_id = app.world_mut().spawn_empty().id();
        app.world_mut()
            .spawn(RenderedCesium3dTileContent {
                layer_id,
                feature_id: None,
                data_requester_id,
                is_visible,
                touched,
            })
            .id()
    }

    /// Runs `mark_rendered_tiles` on `root`, returning `root` afterward.
    /// `pooled` lists rendered entities to seed into the retention pool.
    #[allow(clippy::type_complexity)]
    fn run_mark(
        app: &mut App,
        mut root: Cesium3dTileContent,
        pooled: &[Entity],
    ) -> Cesium3dTileContent {
        let layer_id = app.world_mut().spawn_empty().id();
        let base_url = Arc::new(Url::parse("https://example.com/t.json").unwrap());
        let mut pool = Cesium3dTilesRetentionPool::default();
        for e in pooled {
            pool.entries.insert(
                *e,
                navara_memory::RetainedEntry {
                    retained_at: 0,
                    cost: navara_memory::TileCost::default(),
                },
            );
        }
        let mut state: SystemState<(
            Commands,
            ResMut<BufferStore>,
            ResMut<Cesium3dTilesNestedTreeMap>,
            Cesium3dTileContentRequesterQuery,
            Query<&mut RenderedCesium3dTileContent>,
        )> = SystemState::new(app.world_mut());
        {
            let (mut commands, mut buf, mut nested_map, requesters, mut rendered_tiles) =
                state.get_mut(app.world_mut()).unwrap();
            let loading = Loading {
                layer_id,
                requesters: &requesters,
                pool: &pool,
            };
            mark_rendered_tiles(
                &loading,
                &mut commands,
                &mut buf,
                &mut nested_map,
                &mut rendered_tiles,
                Above {
                    tileset: TilesetRef {
                        base_url: &base_url,
                        is_v1_1: false,
                    },
                    hidden: false,
                    replaces: false,
                },
                &mut root,
            );
        }
        state.apply(app.world_mut());
        root
    }

    fn new_app() -> App {
        let mut app = App::new();
        app.init_resource::<BufferStore>();
        app.init_resource::<Cesium3dTilesNestedTreeMap>();
        app
    }

    #[test]
    fn keeps_children_when_only_pooled_descendant() {
        // FIX 5: an out-of-touch parent whose sole descendant is a *pooled*
        // (invisible + untouched, but retention-pool member) rendered tile MUST
        // keep its `children` subtree resident. Pruning would sever the pooled
        // tile's `rendered_tile_id` link and strand it as an unrevivable orphan
        // (the pool purge keeps `!is_visible && !touched` entries forever), so a
        // pan-back would re-parse and refetch the whole subtree and each pan
        // cycle would leak one dead orphaned copy into the budget. Keeping the
        // subtree alive lets the pool reactivate the tile in place on revisit.
        let mut app = new_app();
        let pooled = spawn_rendered(&mut app, false, false);
        let root = untouched_parent(renderable_child(pooled));

        let root = run_mark(&mut app, root, &[pooled]);

        assert!(
            root.children.is_some(),
            "a pooled descendant must keep the subtree resident so it is not orphaned"
        );
        assert!(app.world().get_entity(pooled).is_ok());
    }

    #[test]
    fn prunes_children_when_no_rendered_descendant() {
        // A subtree with NO rendered entity at all (not visible, not touched,
        // not pooled) is safely pruned — there is no `rendered_tile_id` to
        // orphan — so its reconstructable metadata heap is reclaimed.
        let mut app = new_app();
        let orphaned = spawn_rendered(&mut app, false, false);
        // The rendered entity exists but is NOT in the retention pool.
        let root = untouched_parent(renderable_child(orphaned));

        let root = run_mark(&mut app, root, &[]);

        assert!(
            root.children.is_none(),
            "a subtree with no visible/touched/pooled rendered tile is pruned"
        );
    }

    #[test]
    fn keeps_children_when_descendant_active() {
        // Converse: a visible descendant is *active*, so pruning would orphan
        // its `rendered_tile_id`; `children` must be retained.
        let mut app = new_app();
        let visible = spawn_rendered(&mut app, true, false);
        let mut child = renderable_child(visible);
        // Drive the child down the "keep visible" branch of mark_rendered_tiles.
        child.state.touched = true;
        child.state.leaf = true;
        child.state.is_data_loaded = true;
        child.state.is_visible = true;
        let root = untouched_parent(child);

        let root = run_mark(&mut app, root, &[]);

        assert!(
            root.children.is_some(),
            "an active (visible) descendant must keep the subtree resident"
        );
    }

    #[test]
    fn spawns_rendered_entity_per_content() {
        let mut app = new_app();
        let mut slot = |uri: &str, kind| ContentSlot {
            uri: uri.to_string(),
            kind,
            data_requester_id: Some(app.world_mut().spawn_empty().id()),
            rendered_tile_id: None,
            metadata: None,
        };
        let mut root = Cesium3dTileContent {
            contents: smallvec::smallvec![
                slot("a.b3dm", ContentKind::B3dm),
                slot("b.pnts", ContentKind::Pnts)
            ],
            children: None,
            refine: Refine::Add,
            bounding_volume: None,
            transform: Transform::IDENTITY,
            geometric_error: 0.,
            implicit: None,
            skipped_content: false,
            state: Default::default(),
        };
        root.state.touched = true;
        root.state.leaf = true;
        root.state.is_data_loaded = true;
        root.state.is_visible = true;

        let root = run_mark(&mut app, root, &[]);

        for slot in &root.contents {
            let rendered = slot.rendered_tile_id.expect("every content is rendered");
            assert_eq!(
                app.world()
                    .get::<RenderedCesium3dTileContent>(rendered)
                    .unwrap()
                    .data_requester_id,
                slot.data_requester_id.unwrap()
            );
        }
    }

    /// An ADD content built hidden under a drawn REPLACE tile stays
    /// touched, so that it is not released before it is drawn: `t` under the
    /// ADD `p` under the drawn REPLACE `root`.
    #[test]
    fn keeps_a_hidden_add_content_under_a_drawn_replace_tile() {
        let mut app = new_app();
        let rendered = spawn_rendered(&mut app, true, false);
        let mut t = renderable_child(rendered);
        t.refine = Refine::Add;
        t.state.touched = true;
        t.state.leaf = true;
        t.state.is_data_loaded = true;
        t.state.is_visible = true;
        let mut p = untouched_parent(t);
        p.refine = Refine::Add;
        p.state.touched = true;
        let mut root = untouched_parent(p);
        root.contents[0].data_requester_id = Some(app.world_mut().spawn_empty().id());
        root.state.touched = true;
        root.state.leaf = true;
        root.state.is_data_loaded = true;
        root.state.is_visible = true;

        run_mark(&mut app, root, &[]);

        let t = app
            .world()
            .get::<RenderedCesium3dTileContent>(rendered)
            .unwrap();
        assert!(
            !t.is_visible && t.touched,
            "visible {}, touched {}",
            t.is_visible,
            t.touched
        );
    }

    /// A drawn REPLACE tile whose content was built without a model draws
    /// nothing, so the tiles under it stay drawn.
    #[test]
    fn hides_nothing_under_a_replace_tile_without_a_model() {
        let mut app = new_app();
        let child = spawn_rendered(&mut app, true, true);
        let mut c = renderable_child(child);
        c.state.touched = true;
        c.state.leaf = true;
        c.state.is_data_loaded = true;
        c.state.is_visible = true;
        // The parent's content entity, which `construct` gave no model.
        let parent = spawn_rendered(&mut app, true, true);
        let mut root = untouched_parent(c);
        root.contents[0].rendered_tile_id = Some(parent);
        root.contents[0].data_requester_id = Some(app.world_mut().spawn_empty().id());
        root.state.touched = true;
        root.state.leaf = true;
        root.state.is_data_loaded = true;
        root.state.is_visible = true;

        run_mark(&mut app, root, &[]);

        let c = app
            .world()
            .get::<RenderedCesium3dTileContent>(child)
            .unwrap();
        assert!(c.is_visible, "the tile under it is hidden");
    }

    /// A drawn REPLACE tile with several contents, one of them built
    /// without a model, still draws the others, so the tiles under it are
    /// hidden.
    #[test]
    fn hides_the_tiles_under_a_replace_tile_with_one_content_without_a_model() {
        let mut app = new_app();
        let child = spawn_rendered(&mut app, true, true);
        let mut c = renderable_child(child);
        c.state.touched = true;
        c.state.leaf = true;
        c.state.is_data_loaded = true;
        c.state.is_visible = true;
        // The parent's two content entities: one with a model, one without.
        let with_model = spawn_rendered(&mut app, true, true);
        let model = app.world_mut().spawn_empty().id();
        app.world_mut()
            .get_mut::<RenderedCesium3dTileContent>(with_model)
            .unwrap()
            .feature_id = Some(model);
        let without_model = spawn_rendered(&mut app, true, true);
        let mut root = untouched_parent(c);
        root.contents[0].rendered_tile_id = Some(with_model);
        root.contents[0].data_requester_id = Some(app.world_mut().spawn_empty().id());
        root.contents.push(ContentSlot {
            uri: "q.b3dm".to_string(),
            kind: ContentKind::B3dm,
            data_requester_id: Some(app.world_mut().spawn_empty().id()),
            rendered_tile_id: Some(without_model),
            metadata: None,
        });
        root.state.touched = true;
        root.state.leaf = true;
        root.state.is_data_loaded = true;
        root.state.is_visible = true;

        run_mark(&mut app, root, &[]);

        let c = app
            .world()
            .get::<RenderedCesium3dTileContent>(child)
            .unwrap();
        assert!(!c.is_visible, "the tile under it is drawn");
    }

    /// A drawn REPLACE tile with two contents, one loaded and one failed,
    /// draws nothing, as a tile is built once every content has loaded, so
    /// the tile under it stays drawn.
    #[test]
    fn draws_the_tiles_under_a_replace_tile_with_one_failed_content() {
        let mut app = new_app();
        let child = spawn_rendered(&mut app, true, true);
        let mut c = renderable_child(child);
        c.state.touched = true;
        c.state.leaf = true;
        c.state.is_data_loaded = true;
        c.state.is_visible = true;
        let requester = |app: &mut App, status| {
            app.world_mut()
                .spawn((
                    super::super::Cesium3dTileContentDataRequesterMarker,
                    crate::b3dm::B3dmDataRequesterMarker,
                    navara_data_requester::DataRequester {
                        status,
                        ..Default::default()
                    },
                ))
                .id()
        };
        let loaded = requester(&mut app, DataRequesterStatus::Success);
        let failed = requester(&mut app, DataRequesterStatus::Fail);
        let mut root = untouched_parent(c);
        root.contents[0].data_requester_id = Some(loaded);
        root.contents.push(ContentSlot {
            uri: "q.b3dm".to_string(),
            kind: ContentKind::B3dm,
            data_requester_id: Some(failed),
            rendered_tile_id: None,
            metadata: None,
        });
        root.state.touched = true;
        root.state.leaf = true;
        // As `mark_leaves` leaves it: not every content loaded.
        root.state.is_data_loaded = false;
        root.state.is_visible = true;

        let root = run_mark(&mut app, root, &[]);

        assert!(root.contents.iter().all(|s| s.rendered_tile_id.is_none()));
        let c = app
            .world()
            .get::<RenderedCesium3dTileContent>(child)
            .unwrap();
        assert!(c.is_visible, "the tile under it is hidden");
    }

    /// A drawn REPLACE tile whose content URI does not resolve is never
    /// requested and draws nothing, so the tile under it stays drawn.
    #[test]
    fn draws_the_tiles_under_a_replace_tile_whose_content_uri_does_not_resolve() {
        let mut app = new_app();
        let child = spawn_rendered(&mut app, true, true);
        let mut c = renderable_child(child);
        c.state.touched = true;
        c.state.leaf = true;
        c.state.is_data_loaded = true;
        c.state.is_visible = true;
        let mut root = untouched_parent(c);
        root.contents[0].uri = "http://[/p.b3dm".to_string();
        root.state.touched = true;
        root.state.leaf = true;
        root.state.is_visible = true;

        let root = run_mark(&mut app, root, &[]);

        assert!(root.contents[0].data_requester_id.is_none());
        let c = app
            .world()
            .get::<RenderedCesium3dTileContent>(child)
            .unwrap();
        assert!(c.is_visible, "the tile under it is hidden");
    }

    #[test]
    fn keeps_children_when_descendant_touched() {
        // A touched (REPLACE parent mid-refinement) descendant is active too.
        let mut app = new_app();
        let touched_entity = spawn_rendered(&mut app, false, true);
        let mut child = renderable_child(touched_entity);
        child.state.touched = true;
        child.state.leaf = true;
        child.state.is_data_loaded = true;
        // Not visible, but its rendered entity carries `touched = true`.
        let root = untouched_parent(child);

        let root = run_mark(&mut app, root, &[]);

        assert!(
            root.children.is_some(),
            "a touched descendant must keep the subtree resident"
        );
    }
}
