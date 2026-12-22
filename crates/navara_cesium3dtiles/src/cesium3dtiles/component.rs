//! Core Components and Data Structures for Cesium 3D Tiles
//!
//! This module defines the core components used throughout the 3D Tiles system.
//! These components represent the runtime state of tiles and are managed by
//! the traversal systems.
//!
//! # Component Hierarchy
//!
//! ```text
//! Cesium3dTilesLayer (layer definition)
//!     ↓
//! Cesium3dTilesTree (root tile tree, attached to entity)
//!     └── Cesium3dTileContent (recursive tile state, stored in tree)
//!         └── ContentSlot (one per content)
//!             ├── data_requester_id → DataRequester entity
//!             └── rendered_tile_id → RenderedCesium3dTileContent entity
//!                                         └── feature_id → Model entity
//! ```
//!
//! # Key Concepts
//!
//! - **Tree vs Content**: `Cesium3dTilesTree` is an ECS component, while
//!   `Cesium3dTileContent` is a regular struct stored within the tree.
//!
//! - **Entity References**: Tiles store `Entity` IDs to reference related
//!   entities (data requesters, rendered tiles, features).
//!
//! - **State Management**: `Cesium3dTileContentState` tracks traversal state
//!   that changes every frame (visibility, SSE, loading status).

use bevy_ecs::{component::Component, entity::Entity, system::Query};
use bevy_log::warn;
use navara_core::{Angle, BoundingSphere, BoundingVolume, Extent, Obb};
use navara_data_requester::DataRequesterExtension;
use navara_feature_component::{id::FeatureId, model::GltfResourceBase, render::RenderableFeature};
use navara_layer::Cesium3dTilesLayer;
use navara_material::Appearance;
use navara_math::{FloatType, Mat4, Transform, Vec3};
use navara_parser::cesium3dtiles::{
    self,
    metadata_entity::resolve_metadata_entity,
    tileset::{Groups, Refine},
};
use serde::Serialize;
use serde_json::Value;
use smallvec::SmallVec;
use std::{collections::HashMap, f64::consts::TAU, sync::Arc};
use url::{ParseError, Url};

use super::implicit::{ImplicitRoot, ImplicitTile};
use navara_parser::cesium3dtiles::implicit::TileCoords;

/// Type alias for tile metadata from the tileset.json.
///
/// This is the static metadata that doesn't change at runtime.
pub type Cesium3dTileContentMetadata = navara_parser::cesium3dtiles::tileset::Tile;

/// Parsed tileset.json metadata.
///
/// Stores the complete parsed tileset.json file, including geometric error,
/// asset info, and the root tile definition.
#[derive(Debug, Component)]
pub struct Cesium3dTilesMetadata(pub navara_parser::cesium3dtiles::tileset::Tileset);

/// The root of a 3D Tiles tree structure.
///
/// This component is attached to entities that represent tile trees.
/// There can be multiple trees per layer (when using external tilesets).
#[derive(Debug, Component)]
pub struct Cesium3dTilesTree {
    /// Entity ID of the parent [`Cesium3dTilesLayer`]
    pub layer_id: Entity,
    /// Base URL for resolving relative content URLs.
    /// Wrapped in `Arc` so the recursive traversal can hand it down without
    /// cloning the underlying `Url` (which would heap-allocate per tile).
    pub base_url: Arc<Url>,
    /// The root tile content (contains the full tree recursively)
    pub root: Cesium3dTileContent,
    /// Maximum screen-space error threshold for LOD selection
    pub max_sse: f32,
    /// Maximum number of tiles to render (soft limit)
    pub max_num_rendered_tiles: u32,
    /// Current count of rendered tiles
    pub num_rendered_tiles: u32,
    /// Whether this tileset is 3D Tiles version 1.1.
    pub is_v1_1: bool,
    pub scope: TilesetMetadataScope,
}

/// Metadata definitions of the root tileset JSON. Every tile resolves against
/// them, nested tilesets included: as in CesiumJS, the `schema` and `groups`
/// of a nested tileset are not read.
/// <https://github.com/CesiumGS/cesium/blob/main/packages/engine/Source/Scene/findTileMetadata.js>
#[derive(Debug, Default, Clone)]
pub struct TilesetMetadataScope {
    /// Resolves JSON metadata entities and the property tables of
    /// `EXT_structural_metadata` in glTF content.
    pub schema: Option<Arc<Value>>,
    /// Resolved group metadata entities, referenced by `content.group`.
    pub groups: Option<Arc<Groups<Value>>>,
}

impl TilesetMetadataScope {
    pub fn new(tileset: &navara_parser::cesium3dtiles::tileset::Tileset) -> Self {
        let schema = tileset.schema.clone();
        let groups = tileset.groups.as_ref().map(|groups| {
            Arc::new(groups.map(|g| {
                resolve_metadata_entity(schema.as_ref(), &g.class_, g.properties.as_ref())
            }))
        });
        Self {
            schema: schema.map(Arc::new),
            groups,
        }
    }
}

impl Cesium3dTilesTree {
    pub fn new(
        url: &str,
        layer_id: Entity,
        layer: &Cesium3dTilesLayer,
        metadata: &navara_parser::cesium3dtiles::tileset::Tileset,
    ) -> Result<Self, ParseError> {
        let base_url = Arc::new(Url::parse(url)?);
        let scope = TilesetMetadataScope::new(metadata);
        let root = Cesium3dTileContent::new(&metadata.root, None, &scope);

        let appearance = layer
            .appearances
            .iter()
            .find(|a| matches!(a, Appearance::Model(_)));
        let max_sse = match appearance {
            Some(Appearance::Model(m)) => m.max_sse,
            _ => 2.,
        };

        let is_v1_1 = metadata.asset.version == "1.1";

        Ok(Self {
            layer_id,
            base_url,
            root,
            max_sse,
            max_num_rendered_tiles: 100,
            num_rendered_tiles: 0,
            is_v1_1,
            scope,
        })
    }
}

/// Runtime state for a single tile in the hierarchy.
///
/// This struct is stored recursively within [`Cesium3dTilesTree`] and represents
/// the mutable runtime state of a tile. It's not an ECS component itself.
///
/// # Content Types
///
/// - **Renderable content** (`is_renderable_content() = true`): B3DM, PNTS, GLB files
/// - **Non-renderable content** (`is_renderable_content() = false`): Nested tileset.json
///
/// # Memory Management
///
/// The `children` vector is allocated lazily and cleared when the tile goes
/// out of view. This prevents memory accumulation for deep tile hierarchies.
#[derive(Debug)]
pub struct Cesium3dTileContent {
    /// One slot for `content`, one per supported entry of `contents`; empty
    /// for an empty tile. A [`ContentKind::Json`] slot is always the only one.
    pub contents: SmallVec<[ContentSlot; 1]>,
    /// Child tiles (lazily allocated, cleared when out of view).
    pub children: Option<Vec<Cesium3dTileContent>>,
    /// Refinement strategy (REPLACE or ADD).
    pub refine: Refine,
    /// Bounding volume for frustum culling and SSE distance. Built as an OBB
    /// for both region (ENU-aligned at patch center) and box (preserves the
    /// source orientation) sources, so the envelope stays tight against
    /// curved ellipsoid patches.
    pub bounding_volume: Option<BoundingVolume>,
    /// World transform: the tile's own `transform` composed onto its parent's.
    pub transform: Transform,
    /// The tile's `geometricError`, in meters.
    pub geometric_error: f64,
    /// Where the tile is in an implicit tree: the implicit root tile of the
    /// tileset JSON, and every tile derived from its subtrees.
    pub implicit: Option<ImplicitTile>,
    /// The tile has content, none of it in a format Navara reads: it is
    /// skipped, and under `REPLACE` the tiles under it are drawn whatever its
    /// error.
    pub skipped_content: bool,
    /// Per-frame traversal state.
    pub state: Cesium3dTileContentState,
}

impl Cesium3dTileContent {
    pub fn new(
        tile: &cesium3dtiles::tileset::Tile,
        parent: Option<&Self>,
        scope: &TilesetMetadataScope,
    ) -> Self {
        let schema = scope.schema.as_deref();
        let tile_metadata = tile
            .metadata
            .as_ref()
            .map(|m| resolve_metadata_entity(schema, &m.class_, m.properties.as_ref()));
        let transform = world_transform(&tile.transform, parent);
        let refine = inherited_refine(tile.refine, parent);
        if tile.is_implicit() {
            return Self::implicit_root(tile, transform, refine, scope);
        }
        let new_slot = |content| ContentSlot::new(content, tile_metadata.as_ref(), scope);
        let contents = match (&tile.content, &tile.contents) {
            (Some(content), _) => new_slot(content).into_iter().collect(),
            (None, Some(contents)) => contents
                .iter()
                .filter_map(new_slot)
                .filter(|slot| {
                    // As in CesiumJS, which rejects an external tileset here.
                    let is_tileset = slot.kind == ContentKind::Json;
                    if is_tileset {
                        warn!(
                            "External tileset in 3D Tiles `contents`, skipping: {}",
                            truncate_uri(&slot.uri)
                        );
                    }
                    !is_tileset
                })
                .collect(),
            (None, None) => SmallVec::new(),
        };
        let skipped_content = contents.is_empty()
            && (tile.content.is_some()
                || tile.contents.is_some()
                || tile
                    .extensions
                    .as_ref()
                    .is_some_and(|e| e.contains_key("3DTILES_multiple_contents")));

        Self {
            contents,
            children: None,
            bounding_volume: bounding_volume(&tile.bounding_volume, &transform),
            refine,
            transform,
            geometric_error: tile.geometric_error,
            implicit: None,
            skipped_content,
            state: Cesium3dTileContentState::default(),
        }
    }

    /// The placeholder of the tile with `implicitTiling`, whose content is
    /// its root subtree; a tile without content when it cannot be
    /// subdivided.
    fn implicit_root(
        tile: &cesium3dtiles::tileset::Tile,
        transform: Transform,
        refine: Refine,
        scope: &TilesetMetadataScope,
    ) -> Self {
        let root = match &tile.implicit_tiling {
            Some(implicit) => ImplicitRoot::new(tile, implicit, transform, refine, scope),
            None => Err("3DTILES_implicit_tiling cannot be read"),
        };
        let root = root.map_err(|e| {
            warn!(
                "Implicit tiling in 3D Tiles: {e}, skipping the tile's content and the tiles under it{}",
                tile.unreadable_implicit_tiling
                    .as_ref()
                    .map_or(String::new(), |e| format!(": {e}"))
            );
        });
        let mut placeholder = match root {
            Ok(root) => Arc::new(root).placeholder(TileCoords::ROOT),
            Err(()) => Self {
                contents: SmallVec::new(),
                children: None,
                bounding_volume: None,
                refine,
                transform,
                geometric_error: tile.geometric_error,
                implicit: None,
                skipped_content: true,
                state: Cesium3dTileContentState::default(),
            },
        };
        // The tile's own volume, which a sphere or S2 cell can be.
        placeholder.bounding_volume = bounding_volume(&tile.bounding_volume, &transform);
        placeholder
    }

    /// True for B3DM/PNTS/GLB, false for a nested tileset.json, a subtree
    /// or an empty tile.
    pub fn is_renderable_content(&self) -> bool {
        self.contents
            .first()
            .is_some_and(|slot| !matches!(slot.kind, ContentKind::Json | ContentKind::Subtree))
    }

    /// Whether the tile has no content to draw or descend into.
    pub fn is_empty(&self) -> bool {
        self.contents.is_empty()
    }

    /// Whether the tile's content holds the tiles under it, which the
    /// traversal always descends into, as CesiumJS does:
    /// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetTraversal.js#L56-L66>
    pub fn is_placeholder(&self) -> bool {
        self.contents
            .first()
            .is_some_and(|slot| matches!(slot.kind, ContentKind::Json | ContentKind::Subtree))
    }

    /// Key of the loaded subtree in
    /// [`Cesium3dTilesNestedTreeMap`](super::Cesium3dTilesNestedTreeMap)
    /// of a placeholder of implicit tiling.
    pub fn subtree_requester_id(&self) -> Option<Entity> {
        self.contents
            .first()
            .filter(|slot| slot.kind == ContentKind::Subtree)
            .and_then(|slot| slot.data_requester_id)
    }

    /// The slot of a nested tileset.json.
    pub fn tileset_slot(&self) -> Option<&ContentSlot> {
        self.contents
            .first()
            .filter(|slot| slot.kind == ContentKind::Json)
    }

    /// Key of the loaded nested tileset in
    /// [`Cesium3dTilesNestedTreeMap`](super::Cesium3dTilesNestedTreeMap).
    pub fn tileset_requester_id(&self) -> Option<Entity> {
        self.tileset_slot().and_then(|slot| slot.data_requester_id)
    }

    pub fn reset_state(&mut self) {
        self.state.reset();
    }

    /// Whether every content has been drawn.
    pub fn is_rendered(
        &self,
        rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
        features: &Query<&FeatureId>,
        renderable_features: &Query<&RenderableFeature>,
    ) -> bool {
        self.all_contents_match(rendered_tiles, features, renderable_features, |f| {
            matches!(f, RenderableFeature::Model { render_info, .. } if render_info.is_rendered)
        })
    }

    /// Whether every content is active.
    pub fn is_active(
        &self,
        rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
        features: &Query<&FeatureId>,
        renderable_features: &Query<&RenderableFeature>,
    ) -> bool {
        self.all_contents_match(
            rendered_tiles,
            features,
            renderable_features,
            |f| matches!(f, RenderableFeature::Model { active, .. } if *active),
        )
    }

    fn all_contents_match(
        &self,
        rendered_tiles: &mut Query<&mut RenderedCesium3dTileContent>,
        features: &Query<&FeatureId>,
        renderable_features: &Query<&RenderableFeature>,
        f: impl Fn(&RenderableFeature) -> bool,
    ) -> bool {
        !self.contents.is_empty()
            && self.contents.iter().all(|slot| {
                slot.rendered_tile_id
                    .and_then(|e| rendered_tiles.get(e).ok().and_then(|t| t.feature_id))
                    .and_then(|feature_id| features.get(feature_id).ok().and_then(|f| f.0))
                    .and_then(|id| renderable_features.get(id).ok())
                    .is_some_and(&f)
            })
    }
}

/// World transform of a tile: per 3D Tiles 1.1 its own `transform` is
/// relative to its parent's coordinate system, so it composes onto the
/// parent's world transform.
pub(crate) fn world_transform(own: &[f64; 16], parent: Option<&Cesium3dTileContent>) -> Transform {
    let own = Transform::from_matrix(Mat4::from_cols_array(&own.map(|v| v as FloatType)));
    parent
        .map_or(Transform::IDENTITY, |p| p.transform)
        .mul_transform(own)
}

/// A tile's own `refine`, else its parent's, else REPLACE.
pub(crate) fn inherited_refine(
    own: Option<Refine>,
    parent: Option<&Cesium3dTileContent>,
) -> Refine {
    own.or(parent.map(|p| p.refine)).unwrap_or(Refine::Replace)
}

/// World-space volume of a tile's `boundingVolume`, under its world
/// `transform`; `None` when it has none.
pub(crate) fn bounding_volume(
    volume: &cesium3dtiles::tileset::BoundingVolume,
    transform: &Transform,
) -> Option<BoundingVolume> {
    match (volume.region, volume.sphere, volume.box_) {
        (Some(region), _, _) => Some(region_volume(region)),
        (_, Some(sphere), _) => Some(sphere_volume(sphere, transform)),
        (_, _, Some(box_)) => Some(box_volume(box_, transform)),
        _ => None,
    }
}

/// An OBB aligned with the local east-north-up frame at the center of a
/// `region`. The transform does not apply to a region.
///
/// A region across the antimeridian has its east below its west; its extent
/// then goes on east past π, so that it is not the rest of the globe.
/// standard: 3D Tiles 1.1 §Bounding Volumes (Region)
pub(crate) fn region_volume(
    [west, south, east, north, min_height, max_height]: [f64; 6],
) -> BoundingVolume {
    let east = if east < west { east + TAU } else { east };
    BoundingVolume::Obb(Obb::from_oriented_extent(
        Extent {
            west: Angle::new(west as FloatType),
            south: Angle::new(south as FloatType),
            east: Angle::new(east as FloatType),
            north: Angle::new(north as FloatType),
        },
        min_height as FloatType,
        max_height as FloatType,
    ))
}

/// A `sphere` under `transform`, its radius scaled by the largest axis scale
/// so that a non-uniform scale stays conservative.
pub(crate) fn sphere_volume(
    [cx, cy, cz, radius]: [f64; 4],
    transform: &Transform,
) -> BoundingVolume {
    let center = Vec3::new(cx as FloatType, cy as FloatType, cz as FloatType);
    let scale = [Vec3::X, Vec3::Y, Vec3::Z]
        .map(|axis| transform.transform_vector(axis).length())
        .into_iter()
        .fold(0., FloatType::max);
    BoundingVolume::Sphere(BoundingSphere::new(
        transform.transform_point(center),
        (radius as FloatType) * scale,
    ))
}

/// A `box` under `transform`, keeping its axes: a box volume is oriented, and
/// an axis-aligned hull of it would be loose.
pub(crate) fn box_volume(box_: [f64; 12], transform: &Transform) -> BoundingVolume {
    let v = |i: usize| {
        Vec3::new(
            box_[i] as FloatType,
            box_[i + 1] as FloatType,
            box_[i + 2] as FloatType,
        )
    };
    BoundingVolume::Obb(Obb::new(
        transform.transform_point(v(0)),
        [v(3), v(6), v(9)].map(|axis| transform.transform_vector(axis)),
    ))
}

/// One content of a tile, with the entities that load and render it.
#[derive(Debug)]
pub struct ContentSlot {
    /// Relative URL to the content (may be a path, not full URL).
    pub uri: String,
    pub kind: ContentKind,
    /// Entity with [`DataRequester`](navara_data_requester::DataRequester)
    /// for this content.
    ///
    /// For a [`ContentKind::Json`] slot this is the metadata data requester
    /// that fetched the nested `tileset.json` — it is also the key into
    /// [`Cesium3dTilesNestedTreeMap`](super::Cesium3dTilesNestedTreeMap).
    pub data_requester_id: Option<Entity>,
    /// Entity with [`RenderedCesium3dTileContent`] when the content is rendered.
    pub rendered_tile_id: Option<Entity>,
    /// JSON of the resolved `{ tile?, content?, group? }` metadata; `None`
    /// when none of them is defined.
    pub metadata: Option<Arc<str>>,
}

impl ContentSlot {
    /// A slot for a content of the tileset JSON, with its metadata. `None`
    /// for a content without a URI or in an unsupported format.
    pub(crate) fn new(
        content: &cesium3dtiles::tileset::Content,
        tile_metadata: Option<&Value>,
        scope: &TilesetMetadataScope,
    ) -> Option<Self> {
        // Legacy tilesets name the content URI `url`.
        let uri = content.uri.as_ref().or(content.url.as_ref())?;
        let mut slot = Self::from_uri(uri)?;
        slot.metadata = content_metadata(tile_metadata, content, scope);
        Some(slot)
    }

    /// A slot for the content at `uri`, without metadata. `None` for an
    /// unsupported format.
    pub(crate) fn from_uri(uri: &str) -> Option<Self> {
        let Some(kind) = ContentKind::from_uri(uri) else {
            // TODO: support other formats like cmpt.
            // The tile is kept so its children still render.
            if !uri.is_empty() {
                warn!(
                    "Unsupported 3D Tiles content, skipping: {}",
                    truncate_uri(uri)
                );
            }
            return None;
        };
        Some(Self {
            uri: uri.to_owned(),
            kind,
            data_requester_id: None,
            rendered_tile_id: None,
            metadata: None,
        })
    }
}

fn content_metadata(
    tile_metadata: Option<&Value>,
    content: &cesium3dtiles::tileset::Content,
    scope: &TilesetMetadataScope,
) -> Option<Arc<str>> {
    #[derive(Serialize)]
    struct ContentMetadata<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        tile: Option<&'a Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        group: Option<&'a Value>,
    }

    let metadata = ContentMetadata {
        tile: tile_metadata,
        content: content.metadata.as_ref().map(|m| {
            resolve_metadata_entity(scope.schema.as_deref(), &m.class_, m.properties.as_ref())
        }),
        group: content
            .group
            .as_ref()
            .and_then(|g| scope.groups.as_ref()?.get(g)),
    };
    if metadata.tile.is_none() && metadata.content.is_none() && metadata.group.is_none() {
        return None;
    }
    serde_json::to_string(&metadata).ok().map(Into::into)
}

/// A data URI can be megabytes long.
fn truncate_uri(uri: &str) -> String {
    uri.chars().take(128).collect()
}

/// Supported format of a tile's content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentKind {
    /// A nested tileset.
    Json,
    B3dm,
    I3dm,
    Pnts,
    Glb,
    /// JSON glTF, which the frontend packs into a GLB, so it is then handled
    /// as [`Self::Glb`].
    Gltf,
    /// A subtree of implicit tiling, the content of its placeholder tile.
    Subtree,
}

impl ContentKind {
    /// Format of a content URI: from the extension of its path, or for a
    /// `data:` URI from its media type or the magic of its payload. `None`
    /// when unsupported.
    pub(crate) fn from_uri(uri: &str) -> Option<Self> {
        if let Some(data) = uri.strip_prefix("data:") {
            return Self::from_data_uri(data);
        }
        match content_extension(uri)? {
            "json" => Some(Self::Json),
            "b3dm" => Some(Self::B3dm),
            "i3dm" => Some(Self::I3dm),
            "pnts" => Some(Self::Pnts),
            "glb" => Some(Self::Glb),
            "gltf" => Some(Self::Gltf),
            _ => None,
        }
    }

    /// `data` is the URI after `data:`, i.e. `[<media type>][;base64],<payload>`.
    fn from_data_uri(data: &str) -> Option<Self> {
        let (header, payload) = data.split_once(',')?;
        match header.split(';').next() {
            Some("application/json") => return Some(Self::Json),
            Some("model/gltf-binary") => return Some(Self::Glb),
            Some("model/gltf+json") => return Some(Self::Gltf),
            _ => {}
        }
        let magic = if header.ends_with(";base64") {
            base64_magic(payload)?
        } else {
            payload.as_bytes().get(..4)?.try_into().ok()?
        };
        match &magic {
            b"b3dm" => Some(Self::B3dm),
            b"i3dm" => Some(Self::I3dm),
            b"pnts" => Some(Self::Pnts),
            b"glTF" => Some(Self::Glb),
            [b'{', ..] => Some(Self::Json),
            _ => None,
        }
    }

    pub(crate) fn data_requester_extension(self) -> DataRequesterExtension {
        match self {
            Self::Json => DataRequesterExtension::Json,
            Self::B3dm => DataRequesterExtension::B3dm,
            Self::I3dm => DataRequesterExtension::I3dm,
            Self::Pnts => DataRequesterExtension::Pnts,
            Self::Glb => DataRequesterExtension::Glb,
            Self::Gltf => DataRequesterExtension::Gltf,
            Self::Subtree => DataRequesterExtension::Subtree,
        }
    }
}

/// First 4 bytes of a base64 payload, decoded from its first 6 characters.
fn base64_magic(payload: &str) -> Option<[u8; 4]> {
    let mut bits = 0u64;
    let mut len = 0;
    for c in payload.bytes().take(6) {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        bits = bits << 6 | u64::from(v);
        len += 1;
    }
    // 6 characters hold 36 bits; the magic is the top 32.
    (len == 6).then(|| ((bits >> 4) as u32).to_be_bytes())
}

/// Resolves a content URI against the tileset URL, carrying over the
/// tileset's query parameters the URI does not set. A `data:` URI is used as
/// is, since a query would corrupt its payload.
pub(crate) fn resolve_content_url(base_url: &Url, uri: &str) -> Result<Url, ParseError> {
    if uri.starts_with("data:") {
        return Url::parse(uri);
    }
    let mut url = base_url.join(uri)?;
    let base_query = base_url.query_pairs().into_owned();
    let new_query: HashMap<String, String> = url.query_pairs().into_owned().collect();
    for (key, value) in base_query {
        if new_query.contains_key(&key) {
            continue;
        }
        url.query_pairs_mut()
            .append_pair(key.as_ref(), value.as_ref());
    }
    Ok(url)
}

/// Extension of a content URI's path, ignoring its query and fragment.
fn content_extension(uri: &str) -> Option<&str> {
    let path = uri.split(['?', '#']).next()?;
    let (_, ext) = path.rsplit_once('.')?;
    (!ext.contains('/')).then_some(ext)
}

/// Resource base for a glTF fetched from `url`, so its relative URIs resolve
/// like [`resolve_content_url`] resolves content URIs.
/// `None` unless `url` is http(s): `blob:`/`data:` URLs cannot be a base.
pub(crate) fn gltf_resource_base(url: &str) -> Option<Arc<GltfResourceBase>> {
    let url = Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    Some(Arc::new(GltfResourceBase {
        path: url.join(".").ok()?.into(),
        query: url.query().map(str::to_owned),
    }))
}

/// Per-frame traversal state for a tile.
///
/// This state is reset at the beginning of each traversal and updated
/// during the [`mark_leaves`](super::traversal::mark_leaves) phase.
/// It's used by [`mark_rendered_tiles`](super::traversal::mark_rendered_tiles)
/// to determine what actions to take for each tile.
#[derive(Debug, Default)]
pub struct Cesium3dTileContentState {
    /// True if this tile is a leaf (should be rendered).
    pub leaf: bool,
    /// Whether the tile was touched in the previous frame.
    pub touched_last_frame: bool,
    /// Whether the tile is within camera frustum.
    pub is_visible: bool,
    /// Built but not drawn: the tiles drawn in its place stay until it is
    /// rendered.
    pub hidden: bool,
    /// Its children are drawn in its place this frame.
    pub refined: bool,
    /// Marked for removal (nested tileset cleanup).
    pub removed: bool,
    /// Whether this content was touched while traversing.
    pub touched: bool,
    /// Whether tile data has been successfully loaded.
    pub is_data_loaded: bool,
    /// Whether this tile was rendered in the previous frame.
    pub is_rendered_last_frame: bool,
    /// For REPLACE refinement: true when all children are loaded.
    pub are_all_children_loaded: bool,
    /// Distance from camera to tile bounding volume.
    pub distance_from_camera: f32,
    /// Calculated screen-space error for this tile.
    pub sse: f32,
    /// What `traversal::stands_in` returned for this tile without content
    /// this frame, so that each tile is gone through once.
    pub stands_in: Option<bool>,
}

impl Cesium3dTileContentState {
    fn reset(&mut self) {
        self.leaf = false;
        self.removed = false;
        self.is_visible = false;
        self.hidden = false;
        self.refined = false;
        self.touched = false;
        self.is_data_loaded = false;
        self.distance_from_camera = 0.;
        self.sse = 0.;
        self.stands_in = None;
    }
}

/// Represents a tile that is currently being rendered.
///
/// This component is spawned on an entity when a tile becomes visible.
/// It's paired with a format-specific marker component:
/// - [`RenderedCesium3dTileContentB3dmMarker`]
/// - [`RenderedCesium3dTileContentPntsMarker`]
/// - [`RenderedCesium3dTileContentGlbMarker`]
///
/// # Lifecycle
///
/// 1. Spawned by [`update_or_spawn_rendered_tile`](super::traversal)
/// 2. Triggers `construct_model_by_cesium3dtiles_layer` via `Added` query
/// 3. `feature_id` is set when model entity is created
/// 4. Visibility toggled based on traversal results
/// 5. Despawned by `remove_invisible_rendered_tiles` when no longer needed
#[derive(Component)]
pub struct RenderedCesium3dTileContent {
    /// Parent layer entity.
    pub layer_id: Entity,
    /// Entity with model components (set after construction).
    pub feature_id: Option<Entity>,
    /// Entity with DataRequester containing tile data.
    pub data_requester_id: Entity,
    /// Whether the tile should be visible in the scene.
    pub is_visible: bool,
    /// Whether the tile was touched during traversal (for REPLACE refinement).
    pub touched: bool,
}

/// Transform component for tile content.
///
/// Stores the tile's transformation matrix from tileset.json.
/// Used primarily for PNTS (point cloud) tiles.
#[derive(Component)]
pub struct TileTransform {
    pub transform: Transform,
}

#[cfg(test)]
mod tests {
    use std::f64::consts::PI;

    use super::*;

    #[test]
    fn gltf_resource_base_splits_query_containing_slash() {
        let base =
            gltf_resource_base("https://example.com/tiles/data/root.glb?sig=a/b&v=1").unwrap();
        assert_eq!(base.path, "https://example.com/tiles/data/");
        assert_eq!(base.query.as_deref(), Some("sig=a/b&v=1"));
    }

    #[test]
    fn content_extension_ignores_query_and_fragment() {
        assert_eq!(content_extension("a/b.b3dm?v=1.2"), Some("b3dm"));
        assert_eq!(content_extension("sub.json#x"), Some("json"));
        assert_eq!(content_extension("v1.0/content"), None);
        assert_eq!(content_extension("content?id=1"), None);
    }

    #[test]
    fn content_kind_from_data_uri() {
        let cases = [
            // "b3dm" + version 1.
            (
                "data:application/octet-stream;base64,YjNkbQEAAAA=",
                Some(ContentKind::B3dm),
            ),
            ("data:;base64,cG50cwEAAAA=", Some(ContentKind::Pnts)),
            ("data:model/gltf-binary;base64,AAAA", Some(ContentKind::Glb)),
            ("data:model/gltf+json,{}", Some(ContentKind::Gltf)),
            ("data:application/json,{}", Some(ContentKind::Json)),
            ("data:,{\"asset\":{}}", Some(ContentKind::Json)),
            ("data:;base64,aTNkbQEAAAA=", Some(ContentKind::I3dm)),
            // "cmpt".
            ("data:;base64,Y21wdAEAAAA=", None),
            ("data:;base64,YjNk", None),
            ("data:;base64", None),
        ];
        for (uri, kind) in cases {
            assert_eq!(ContentKind::from_uri(uri), kind, "{uri}");
        }
    }

    #[test]
    fn resolve_content_url_keeps_data_uri_intact() {
        let base = Url::parse("https://example.com/t/tileset.json?key=1").unwrap();
        assert_eq!(
            resolve_content_url(&base, "a.b3dm").unwrap().as_str(),
            "https://example.com/t/a.b3dm?key=1"
        );
        let data = "data:application/octet-stream;base64,YjNkbQEAAAA=";
        assert_eq!(resolve_content_url(&base, data).unwrap().as_str(), data);
    }

    #[test]
    fn contents_keep_supported_renderable_slots() {
        let tile = |json: &str| {
            let tile: cesium3dtiles::tileset::Tile = serde_json::from_str(json).unwrap();
            Cesium3dTileContent::new(&tile, None, &TilesetMetadataScope::default())
        };
        let kinds = |t: &Cesium3dTileContent| t.contents.iter().map(|s| s.kind).collect::<Vec<_>>();

        let multi = tile(
            r#"{"contents": [{"uri": "a.b3dm"}, {"uri": "b.cmpt"}, {"uri": "c.glb"}, {"uri": "d.json"}]}"#,
        );
        assert_eq!(kinds(&multi), [ContentKind::B3dm, ContentKind::Glb]);
        assert!(multi.is_renderable_content());

        // A single `content` may still be a nested tileset.
        let nested = tile(r#"{"content": {"uri": "d.json"}}"#);
        assert_eq!(kinds(&nested), [ContentKind::Json]);
        assert!(!nested.is_renderable_content());
    }

    #[test]
    fn contents_carry_tile_content_and_group_metadata() {
        let tileset: navara_parser::cesium3dtiles::tileset::Tileset = serde_json::from_value(serde_json::json!({
            "asset": { "version": "1.1" },
            "geometricError": 1,
            "schema": { "id": "s", "classes": {
                "t": { "properties": { "area": { "type": "SCALAR", "componentType": "UINT8", "normalized": true, "scale": 10 } } },
                "g": { "properties": { "name": { "type": "STRING" } } },
            } },
            "groups": [{ "class": "g", "properties": { "name": "a" } }],
            "root": {
                "boundingVolume": { "sphere": [0, 0, 0, 1] },
                "geometricError": 0,
                "metadata": { "class": "t", "properties": { "area": 255 } },
                "contents": [
                    { "uri": "a.b3dm", "group": 0, "metadata": { "class": "c", "properties": { "n": 1 } } },
                    { "uri": "b.b3dm" },
                ],
            },
        }))
        .unwrap();
        let scope = TilesetMetadataScope::new(&tileset);
        let tile = Cesium3dTileContent::new(&tileset.root, None, &scope);
        let metadata = |i: usize| -> Value {
            serde_json::from_str(tile.contents[i].metadata.as_deref().unwrap()).unwrap()
        };

        assert_eq!(
            metadata(0),
            serde_json::json!({
                "tile": { "class": "t", "properties": { "area": 10.0 } },
                "content": { "class": "c", "properties": { "n": 1 } },
                "group": { "class": "g", "properties": { "name": "a" } },
            })
        );
        assert_eq!(
            metadata(1),
            serde_json::json!({ "tile": { "class": "t", "properties": { "area": 10.0 } } })
        );
    }

    fn parse_tile(json: serde_json::Value) -> cesium3dtiles::tileset::Tile {
        serde_json::from_value(json).unwrap()
    }

    fn build(json: serde_json::Value, parent: Option<&Cesium3dTileContent>) -> Cesium3dTileContent {
        Cesium3dTileContent::new(&parse_tile(json), parent, &TilesetMetadataScope::default())
    }

    /// Geodetic (radians, meters) to ECEF on WGS84, written from the
    /// definition so that it shares no code with the engine.
    fn geodetic_to_ecef(lng: f64, lat: f64, height: f64) -> Vec3 {
        let a = 6_378_137.0;
        let f = 1.0 / 298.257_223_563;
        let e2 = f * (2.0 - f);
        let n = a / (1.0 - e2 * lat.sin().powi(2)).sqrt();
        Vec3::new(
            (n + height) * lat.cos() * lng.cos(),
            (n + height) * lat.cos() * lng.sin(),
            (n * (1.0 - e2) + height) * lat.sin(),
        )
    }

    /// Column-major, as in tileset.json: a rotation of 90° about +Z, then a
    /// translation, so that composing it in the wrong order moves points.
    const ROTATE_Z_THEN_TRANSLATE: [f64; 16] = [
        0., 1., 0., 0., -1., 0., 0., 0., 0., 0., 1., 0., 100., 200., 300., 1.,
    ];

    fn obb(tile: &Cesium3dTileContent) -> &Obb {
        match tile.bounding_volume.as_ref().unwrap() {
            BoundingVolume::Obb(obb) => obb,
            other => panic!("expected an OBB, got {other:?}"),
        }
    }

    /// The region's corners, edge midpoints and center lie in its volume,
    /// which reaches along each of its axes at most `slack` m past them.
    fn check_region_volume(region: [f64; 6], transform: Option<[f64; 16]>, slack: f64) {
        let [west, south, east, north, min_height, max_height] = region;
        let mut json =
            serde_json::json!({ "boundingVolume": { "region": region }, "geometricError": 1 });
        if let Some(transform) = transform {
            json["transform"] = serde_json::json!(transform);
        }
        let tile = build(json, None);
        let obb = obb(&tile);

        // Across the antimeridian, east is below west.
        let east = if east < west { east + 2. * PI } else { east };
        let mut points = vec![];
        for lng in [west, (west + east) / 2., east] {
            for lat in [south, (south + north) / 2., north] {
                for height in [min_height, max_height] {
                    points.push(geodetic_to_ecef(lng, lat, height));
                }
            }
        }
        for p in &points {
            assert!(
                obb.distance_to_point(*p) < 1e-3,
                "{p:?} lies {} m outside",
                obb.distance_to_point(*p)
            );
        }
        for axis in obb.half_axes {
            let unit = axis.normalize();
            let (min, max) = points
                .iter()
                .map(|p| p.dot(unit))
                .fold((f64::INFINITY, f64::NEG_INFINITY), |(min, max), d| {
                    (min.min(d), max.max(d))
                });
            assert!(
                axis.length() <= (max - min) / 2. + slack,
                "half axis {} m over a spread of {} m",
                axis.length(),
                max - min
            );
        }
    }

    /// The region's volume encloses it, and the tile `transform` leaves a
    /// region where it is.
    /// standard: 3D Tiles 1.1 §Bounding Volumes (Region; transforms do not apply to a region)
    /// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification#core-bounding-volumes
    #[test]
    fn region_volume_encloses_the_region_and_ignores_the_transform() {
        // Asymmetric in longitude and latitude, so swapped fields move it;
        // 2 km is room for the surface bulging between the samples (about
        // 1 km over this 0.036 rad diagonal).
        check_region_volume(
            [0.2, 0.6, 0.23, 0.62, -50., 400.],
            Some(ROTATE_Z_THEN_TRANSLATE),
            2_000.,
        );
    }

    /// A region whose east is below its west crosses the antimeridian: its
    /// volume encloses it, and not the rest of the globe between its edges.
    /// standard: 3D Tiles 1.1 §Bounding Volumes (Region)
    /// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification#core-bounding-volumes
    #[test]
    fn region_volume_crosses_the_antimeridian() {
        for (west, east) in [(3.13, -3.13), (3.13, -PI), (PI, -3.13)] {
            check_region_volume([west, 0.6, east, 0.61, 0., 100.], None, 2_000.);
        }
    }

    /// A fixed seed for PR runs; a deep run sets `PROPTEST_RNG_SEED`.
    fn region_config() -> proptest::prelude::ProptestConfig {
        let mut config = proptest::prelude::ProptestConfig::default();
        if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
            config.rng_seed = proptest::test_runner::RngSeed::Fixed(0);
        }
        config
    }

    proptest::proptest! {
        #![proptest_config(region_config())]

        /// Any region within one hemisphere of longitude, across the
        /// antimeridian or not, away from the poles, is enclosed by its volume, and the volume is not much
        /// larger: past the samples by at most the bulge of the ellipsoid
        /// over the region's diagonal, plus 10 m.
        /// standard: 3D Tiles 1.1 §Bounding Volumes (Region)
        /// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification#core-bounding-volumes
        #[test]
        fn region_volume_encloses_any_region(
            west in -PI..PI,
            south in -1.4_f64..1.3,
            width in 0.000_1_f64..0.3,
            height in 0.000_1_f64..0.1,
            min_height in -500_f64..5_000.,
            thickness in 0_f64..3_000.,
        ) {
            let east = west + width;
            let east = if east > PI { east - 2. * PI } else { east };
            let region = [west, south, east, south + height, min_height, min_height + thickness];
            let half_diagonal = 0.5 * (width.powi(2) + height.powi(2)).sqrt();
            let bulge = (6_378_137. + min_height + thickness) * (1. - half_diagonal.cos());
            check_region_volume(region, None, 2. * bulge + 10.);
        }
    }

    /// Column-major: a scale, then a translation of 10 on x.
    fn scale_then_translate(scale: Vec3) -> [f64; 16] {
        [
            scale.x, 0., 0., 0., 0., scale.y, 0., 0., 0., 0., scale.z, 0., 10., 0., 0., 1.,
        ]
    }

    /// Box and sphere volumes are in the tile's frame: the parent's
    /// transform times the tile's own, and a sphere's radius scales by the
    /// largest axis scale.
    /// standard: 3D Tiles 1.1 §Transforms (tile transforms compose from the root down; they apply to box and sphere)
    /// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification#core-transforms
    #[test]
    fn box_and_sphere_volumes_follow_the_composed_transform() {
        check_volumes_follow_the_composed_transform(Vec3::splat(2.));

        // A non-uniform scale of the tile's own, which a TRS holds.
        let sphere = build(
            serde_json::json!({
                "boundingVolume": { "sphere": [0, 0, 0, 7] },
                "geometricError": 1,
                "transform": scale_then_translate(Vec3::new(1., 5., 2.)),
            }),
            None,
        );
        let Some(BoundingVolume::Sphere(sphere)) = sphere.bounding_volume else {
            panic!("expected a sphere");
        };
        assert!((sphere.radius - 7. * 5.).abs() < 1e-9);
    }

    /// Same, under a parent with a non-uniform scale: the composed matrix
    /// is then a scale times a rotation, which a TRS `Transform` cannot hold.
    /// standard: 3D Tiles 1.1 §Transforms
    /// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification#core-transforms
    #[test]
    #[ignore = "bug: a parent's non-uniform scale over a rotated child loses the shear (tile transforms compose as TRS, not as matrices)"]
    fn box_and_sphere_volumes_follow_a_composed_non_uniform_scale() {
        check_volumes_follow_the_composed_transform(Vec3::new(2., 3., 4.));
    }

    fn check_volumes_follow_the_composed_transform(scale: Vec3) {
        let parent = build(
            serde_json::json!({
                "boundingVolume": { "sphere": [0, 0, 0, 1] },
                "geometricError": 1,
                "transform": scale_then_translate(scale),
            }),
            None,
        );
        // parent * own, applied to a point: rotate, +t, scale, then +10 on x.
        let world = |p: Vec3| {
            let rotated = Vec3::new(-p.y, p.x, p.z) + Vec3::new(100., 200., 300.);
            rotated * scale + Vec3::new(10., 0., 0.)
        };
        let world_vector = |v: Vec3| Vec3::new(-v.y, v.x, v.z) * scale;

        let boxed = build(
            serde_json::json!({
                "boundingVolume": { "box": [1, 2, 3, 4, 0, 0, 0, 5, 0, 0, 0, 6] },
                "geometricError": 1,
                "transform": ROTATE_Z_THEN_TRANSLATE,
            }),
            Some(&parent),
        );
        let obb = obb(&boxed);
        assert!(obb.center.distance(world(Vec3::new(1., 2., 3.))) < 1e-9);
        let axes = [
            Vec3::new(4., 0., 0.),
            Vec3::new(0., 5., 0.),
            Vec3::new(0., 0., 6.),
        ];
        for (axis, expected) in obb.half_axes.iter().zip(axes) {
            assert!(axis.distance(world_vector(expected)) < 1e-9, "{axis:?}");
        }

        let sphere = build(
            serde_json::json!({
                "boundingVolume": { "sphere": [1, 2, 3, 7] },
                "geometricError": 1,
                "transform": ROTATE_Z_THEN_TRANSLATE,
            }),
            Some(&parent),
        );
        let Some(BoundingVolume::Sphere(sphere)) = sphere.bounding_volume else {
            panic!("expected a sphere");
        };
        assert!(sphere.center.distance(world(Vec3::new(1., 2., 3.))) < 1e-9);
        let largest_axis_scale = [Vec3::X, Vec3::Y, Vec3::Z]
            .map(|v| world_vector(v).length())
            .into_iter()
            .fold(0., f64::max);
        assert!((sphere.radius - 7. * largest_axis_scale).abs() < 1e-9);

        // A child without its own transform inherits the composed one.
        let grandchild = build(
            serde_json::json!({
                "boundingVolume": { "box": [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
                "geometricError": 1,
            }),
            Some(&boxed),
        );
        assert!(obb_center(&grandchild).distance(world(Vec3::ZERO)) < 1e-9);
    }

    fn obb_center(tile: &Cesium3dTileContent) -> Vec3 {
        obb(tile).center
    }

    /// A tile without `refine` takes its parent's; Navara reads a root
    /// without it (the spec requires it there) as REPLACE.
    /// standard: 3D Tiles 1.1 §Refinement ("the default is to inherit from the parent tile")
    /// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification#core-refinement
    #[test]
    fn refine_is_inherited_from_the_parent() {
        let volume = serde_json::json!({ "sphere": [0, 0, 0, 1] });
        let tile = |refine: Option<&str>, parent: Option<&Cesium3dTileContent>| {
            let mut json = serde_json::json!({ "boundingVolume": volume, "geometricError": 1 });
            if let Some(refine) = refine {
                json["refine"] = refine.into();
            }
            build(json, parent).refine
        };
        assert!(matches!(tile(None, None), Refine::Replace));

        let add_root = build(
            serde_json::json!({ "boundingVolume": volume, "geometricError": 1, "refine": "ADD" }),
            None,
        );
        assert!(matches!(tile(None, Some(&add_root)), Refine::Add));
        assert!(matches!(
            tile(Some("REPLACE"), Some(&add_root)),
            Refine::Replace
        ));
        // Lowercase is deprecated, and CesiumJS still reads it.
        assert!(matches!(tile(Some("add"), None), Refine::Add));
    }

    /// The content of a tile with `implicitTiling` (or the 1.0 extension) is
    /// its root subtree, as in CesiumJS; one whose extension cannot be read,
    /// or whose volume cannot be subdivided, has none, and keeps its volume.
    /// standard: 3D Tiles 1.1 §Implicit Tiling, Implicit Root Tile
    #[test]
    fn it_should_make_an_implicit_root_tile_the_placeholder_of_its_root_subtree() {
        let implicit = serde_json::json!({
            "subdivisionScheme": "QUADTREE",
            "subtreeLevels": 2,
            "availableLevels": 2,
            "subtrees": { "uri": "subtrees/{level}.{x}.{y}.subtree" },
        });
        let region = serde_json::json!({ "region": [-1.3197, 0.69884, -1.3196, 0.69890, 0, 88] });
        let sphere = serde_json::json!({ "sphere": [0, 0, 0, 10] });
        let cases = [
            ("1.1", "implicitTiling", implicit.clone(), &region, true),
            (
                "1.0",
                "extensions",
                serde_json::json!({ "3DTILES_implicit_tiling": implicit }),
                &region,
                true,
            ),
            // Unreadable, the tile is still implicit.
            (
                "1.0",
                "extensions",
                serde_json::json!({ "3DTILES_implicit_tiling": { "subdivisionScheme": "QUADTREE" } }),
                &region,
                false,
            ),
            // A sphere cannot be subdivided.
            ("1.1", "implicitTiling", implicit.clone(), &sphere, false),
        ];
        for (version, key, value, volume, subdivided) in cases {
            let mut root = serde_json::json!({
                "boundingVolume": volume,
                "geometricError": 70,
                "refine": "ADD",
                "content": { "uri": "content/{level}/{x}/{y}.b3dm" },
            });
            root[key] = value.clone();
            let json = serde_json::json!({
                "asset": { "version": version },
                "geometricError": 240,
                "root": root,
            });
            let tileset = navara_parser::cesium3dtiles::tileset::Tileset::from_slice(
                &serde_json::to_vec(&json).unwrap(),
            )
            .unwrap();
            let root =
                Cesium3dTileContent::new(&tileset.root, None, &TilesetMetadataScope::new(&tileset));
            let uris: Vec<_> = root
                .contents
                .iter()
                .map(|slot| (slot.uri.as_str(), slot.kind))
                .collect();
            if subdivided {
                assert_eq!(
                    uris,
                    [("subtrees/0.0.0.subtree", ContentKind::Subtree)],
                    "{value}"
                );
                assert!(root.is_placeholder() && !root.is_renderable_content());
            } else {
                assert!(uris.is_empty(), "{value}");
                assert!(root.implicit.is_none(), "{value}");
            }
            assert!(root.bounding_volume.is_some(), "{value}");
        }
    }

    #[test]
    fn gltf_resource_base_skips_non_http() {
        assert!(gltf_resource_base("blob:https://example.com/0f8c").is_none());
        assert!(gltf_resource_base("data:model/gltf-binary;base64,AA==").is_none());
    }
}
