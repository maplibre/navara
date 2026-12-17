//! The independent expectation model: which tiles a settled view draws for
//! a camera spot, the tiles whose request failed for good and the tiles
//! loaded when a selected tile became failed. It uses only the test tileset,
//! the camera input and those observations, none of the crate's traversal
//! code.

use std::collections::{BTreeMap, BTreeSet};

// oracle-independent: navara_camera, navara_core, navara_math: the camera is
// the system's own input (`Transform`, `CameraFrustum` at the WGS84 radius),
// so the model builds it with the system's types; `in_view` reads the
// frustum's planes, so a plane bug in navara_camera is not caught here.
use navara_camera::CameraFrustum;
use navara_core::WGS84_A_64;
use navara_math::{Transform, Vec3};

use super::scene::{Scene, Spec, Volume, tileset};

/// The max SSE `Cesium3dTilesTree::new` falls back to without a model
/// appearance.
const MAX_SSE: f64 = 2.;
pub(super) const WINDOW_HEIGHT: f64 = 800.;

/// Camera spots: `(y_km, height_km, fov_deg)`, or `None` for a camera
/// looking away from the Earth.
pub(super) const SPOTS: [Option<(f64, f64, f64)>; 7] = [
    Some((0., 3000., 60.)),
    Some((0., 300., 60.)),
    Some((-40., 20., 60.)),
    Some((50., 20., 60.)),
    Some((150., 20., 60.)),
    Some((-150., 120., 30.)),
    None,
];

/// The spot a case starts at.
pub(super) const INITIAL_SPOT: usize = 1;

/// The camera transform and frustum at `SPOTS[spot]`.
pub(super) fn camera_at(spot: usize) -> (Transform, CameraFrustum) {
    let surface = Vec3::new(WGS84_A_64, 0., 0.);
    let (transform, fov) = match SPOTS[spot] {
        Some((y_km, height_km, fov)) => {
            let position = surface + Vec3::new(height_km * 1000., y_km * 1000., 0.);
            let target = Vec3::new(0., y_km * 1000., 0.);
            (
                Transform::from_translation(position).looking_at(target, Vec3::Z),
                fov,
            )
        }
        None => {
            let position = surface * 1.5;
            (
                Transform::from_translation(position).looking_at(surface * 3., Vec3::Z),
                60.,
            )
        }
    };
    let frustum = CameraFrustum::new(&transform, 1., 1e9, fov.to_radians(), 1.);
    (transform, frustum)
}

/// The distance from `p` to the tile's volume, 0 inside it.
fn distance(spec: &Spec, p: Vec3) -> f64 {
    let d = p - spec.center();
    match spec.volume {
        Volume::Sphere => (d.length() - spec.radius()).max(0.),
        Volume::Box => {
            let mut sq = 0.;
            for axis in spec.half_axes() {
                let outside = (d.dot(axis.normalize()).abs() - axis.length()).max(0.);
                sq += outside * outside;
            }
            sq.sqrt()
        }
    }
}

/// How far the tile's volume reaches from its center along `normal`.
fn reach_along(spec: &Spec, normal: Vec3) -> f64 {
    match spec.volume {
        Volume::Sphere => spec.radius(),
        Volume::Box => spec.half_axes().iter().map(|a| a.dot(normal).abs()).sum(),
    }
}

fn sse(camera: &(Transform, CameraFrustum), spec: &Spec) -> f64 {
    let position = camera.0.transform_point(Vec3::ZERO);
    let distance = distance(spec, position).max(1.);
    spec.geometric_error / (distance * (2. * (camera.1.fov * 0.5).tan() / WINDOW_HEIGHT))
}

/// Whether some of the tile's volume is on the inner side of every plane
/// of the frustum (the conservative test: a volume outside the frustum
/// near a corner counts as in view).
pub(super) fn in_view(frustum: &CameraFrustum, spec: &Spec) -> bool {
    for plane in &frustum.planes {
        let normal = plane.normal.as_dvec3();
        if plane.get_distance_to_point(spec.center()) < -reach_along(spec, normal) {
            return false;
        }
    }
    true
}

/// What the selection draws under a tile.
enum Selection {
    Culled,
    NoData,
    Tiles(Vec<&'static str>),
}

/// The inputs of the selection for one layer.
struct Inputs<'a> {
    camera: (Transform, CameraFrustum),
    /// Tiles that draw nothing for good: a request of theirs failed, or
    /// every content of theirs was built without a model.
    failed: &'a BTreeSet<&'static str>,
    /// Per selected tile that failed for good, the uppermost tiles under it
    /// that were loaded when it became so.
    kept: &'a BTreeMap<&'static str, BTreeSet<&'static str>>,
}

/// A tile in view meeting the error is drawn, else its children are (an ADD
/// tile stays drawn under them); where no child in view has data (each
/// failed), or no child is in view, the tile is the finest data. A tile
/// whose contents were all built without a model draws nothing like one
/// that failed, and one with some built without a model draws the others. A nested
/// tileset's tile is a pass-through. A selected tile that failed is stood
/// in for by the uppermost loaded tiles in view under it, and draws nothing
/// else. A tile without content selects like the others and draws nothing,
/// and counts as data for its parent, as in CesiumJS:
/// <https://github.com/CesiumGS/cesium/blob/068c05c0dc2dc2e5d87c8a6c3a1232057d2bc7f8/packages/engine/Source/Scene/Cesium3DTilesetBaseTraversal.js#L247-L289>
/// `selected_failed` collects the selected tiles that failed.
fn select(spec: &Spec, inputs: &Inputs, selected_failed: &mut Vec<&'static str>) -> Selection {
    if spec.nested {
        if inputs.failed.contains(spec.name) {
            return Selection::NoData;
        }
        return select(&spec.children[0], inputs, selected_failed);
    }
    if !in_view(&inputs.camera.1, spec) {
        return Selection::Culled;
    }
    if sse(&inputs.camera, spec) <= MAX_SSE || spec.children.is_empty() {
        return own(spec, inputs, true, selected_failed);
    }
    let mut tiles = vec![];
    let mut with_data = false;
    // A failed child counts as selected even where this tile ends up drawn
    // as the finest data: the tiles it keeps once known give it data.
    for child in &spec.children {
        if let Selection::Tiles(t) = select(child, inputs, selected_failed) {
            tiles.extend(t);
            with_data = true;
        }
    }
    if spec.add {
        // An ADD tile that refines is drawn with its children, not instead
        // of them: its failure keeps nothing.
        if let Selection::Tiles(t) = own(spec, inputs, false, selected_failed) {
            tiles.extend(t);
        } else if !with_data {
            return Selection::NoData;
        }
        return Selection::Tiles(tiles);
    }
    if !with_data {
        return own(spec, inputs, true, selected_failed);
    }
    Selection::Tiles(tiles)
}

/// What `spec` draws by itself; `selected` when the selection stops at it.
fn own(
    spec: &Spec,
    inputs: &Inputs,
    selected: bool,
    selected_failed: &mut Vec<&'static str>,
) -> Selection {
    if spec.empty {
        return Selection::Tiles(vec![]);
    }
    if !inputs.failed.contains(spec.name) {
        return Selection::Tiles(vec![spec.name]);
    }
    if !selected {
        return Selection::NoData;
    }
    selected_failed.push(spec.name);
    let mut tiles = vec![];
    for name in inputs.kept.get(spec.name).into_iter().flatten() {
        if in_view(&inputs.camera.1, spec.find(name).unwrap()) {
            tiles.push(*name);
        }
    }
    if tiles.is_empty() {
        return Selection::NoData;
    }
    Selection::Tiles(tiles)
}

/// The settled selection of a layer.
pub(super) struct Target {
    pub(super) tiles: BTreeSet<&'static str>,
    /// The tiles that failed selected tiles keep.
    pub(super) kept: BTreeSet<&'static str>,
    /// The selected tiles that failed.
    pub(super) selected_failed: Vec<&'static str>,
    /// The tiles kept by selected tiles that failed, left the selection
    /// and are selected again.
    pub(super) kept_on_reselect: BTreeSet<&'static str>,
}

/// A request of `layer` for the content `content` of `tile` that failed for
/// good, or that was answered with bytes that build no model where
/// `no_model`, while `loaded` were the layer's loaded tiles.
pub(super) struct Failure {
    pub(super) layer: String,
    pub(super) tile: &'static str,
    pub(super) content: &'static str,
    pub(super) no_model: bool,
    pub(super) loaded: BTreeSet<&'static str>,
}

/// What one layer's requests and draws did, as far as the rule's exception
/// for failed tiles needs it.
#[derive(Default)]
struct LayerHistory {
    failed: BTreeSet<&'static str>,
    /// The contents built without a model.
    no_model: BTreeSet<&'static str>,
    kept: BTreeMap<&'static str, BTreeSet<&'static str>>,
    /// The failed tiles that were selected at some point.
    ever_selected_failed: BTreeSet<&'static str>,
    /// Those that left the selection and are selected again since.
    reselected: BTreeSet<&'static str>,
}

/// What the steps did to the world outside the app: the inputs of the
/// expectation. The loaded tiles it is given are observed on the app, at
/// the moment a selected tile becomes failed, which is what the rule's
/// exception refers to; the selection itself is computed here.
pub(super) struct Outside {
    scene: Scene,
    spot: usize,
    /// By layer id.
    layers: BTreeMap<String, LayerHistory>,
}

impl Outside {
    pub(super) fn new(scene: Scene) -> Self {
        Self {
            scene,
            spot: INITIAL_SPOT,
            layers: BTreeMap::new(),
        }
    }

    /// The camera moved to `spot`; `loaded` holds each live layer's loaded
    /// tiles.
    pub(super) fn look(&mut self, spot: usize, loaded: &[(String, BTreeSet<&'static str>)]) {
        self.spot = spot;
        for (layer, loaded) in loaded {
            self.update_kept(layer, loaded);
        }
    }

    pub(super) fn fail(&mut self, failure: Failure) {
        let history = self.layers.entry(failure.layer.clone()).or_default();
        if failure.no_model {
            history.no_model.insert(failure.content);
        } else {
            history.failed.insert(failure.tile);
        }
        self.update_kept(&failure.layer, &failure.loaded);
    }

    /// The tiles whose request of `layer` failed for good.
    pub(super) fn failed(&self, layer: &str) -> BTreeSet<&'static str> {
        self.layers
            .get(layer)
            .map_or_else(BTreeSet::new, |h| h.failed.clone())
    }

    /// The tiles of `layer` with a content built without a model, which are
    /// never reported rendered.
    pub(super) fn with_no_model(&self, layer: &str) -> BTreeSet<&'static str> {
        let Some(history) = self.layers.get(layer) else {
            return BTreeSet::new();
        };
        let spec = tileset(self.scene);
        let mut tiles = BTreeSet::new();
        for content in &history.no_model {
            tiles.insert(tile_of(&spec, content));
        }
        tiles
    }

    /// The tiles of `layer` whose contents were all built without a model.
    pub(super) fn without_model(&self, layer: &str) -> BTreeSet<&'static str> {
        let Some(history) = self.layers.get(layer) else {
            return BTreeSet::new();
        };
        let spec = tileset(self.scene);
        let no_failed = LayerHistory {
            no_model: history.no_model.clone(),
            ..LayerHistory::default()
        };
        draws_nothing(&spec, &no_failed)
    }

    /// Whether a content of `layer` was built without a model.
    pub(super) fn has_no_model(&self, layer: &str) -> bool {
        self.layers
            .get(layer)
            .is_some_and(|h| !h.no_model.is_empty())
    }

    /// Starts keeping, under each selected tile that has just failed, the
    /// uppermost loaded tile on each path below it, and stops for those no
    /// longer selected. Nothing under it is fetched while it stays
    /// selected, so what is loaded now is what it keeps.
    fn update_kept(&mut self, layer: &str, loaded: &BTreeSet<&'static str>) {
        let spec = tileset(self.scene);
        let camera = camera_at(self.spot);
        let Some(history) = self.layers.get_mut(layer) else {
            return;
        };
        let mut selected_failed = vec![];
        let draws_nothing = draws_nothing(&spec, history);
        let inputs = Inputs {
            camera,
            failed: &draws_nothing,
            kept: &history.kept,
        };
        select(&spec, &inputs, &mut selected_failed);
        history
            .kept
            .retain(|tile, _| selected_failed.contains(tile));
        history
            .reselected
            .retain(|tile| selected_failed.contains(tile));
        for tile in selected_failed {
            if !history.kept.contains_key(tile) && !history.ever_selected_failed.insert(tile) {
                history.reselected.insert(tile);
            }
            history.kept.entry(tile).or_insert_with(|| {
                let mut under = BTreeSet::new();
                for name in loaded {
                    let ancestors = spec.ancestors(name).unwrap();
                    let Some(depth) = ancestors.iter().position(|a| a.name == tile) else {
                        continue;
                    };
                    if !ancestors[..depth].iter().any(|a| loaded.contains(a.name)) {
                        under.insert(*name);
                    }
                }
                under
            });
        }
    }

    /// What `layer`, once its tileset.json loaded, draws once the view
    /// settles.
    pub(super) fn settled_target(&self, layer: &str) -> Target {
        let history = self.layers.get(layer);
        let none = LayerHistory::default();
        let history = history.unwrap_or(&none);
        let spec = tileset(self.scene);
        let draws_nothing = draws_nothing(&spec, history);
        let inputs = Inputs {
            camera: camera_at(self.spot),
            failed: &draws_nothing,
            kept: &history.kept,
        };
        let mut selected_failed = vec![];
        let target = match select(&spec, &inputs, &mut selected_failed) {
            Selection::Tiles(tiles) => tiles.into_iter().collect(),
            Selection::Culled | Selection::NoData => BTreeSet::new(),
        };
        let (mut kept, mut kept_on_reselect) = (BTreeSet::new(), BTreeSet::new());
        for tile in &selected_failed {
            kept.extend(history.kept.get(tile).into_iter().flatten());
            if history.reselected.contains(tile) {
                kept_on_reselect.extend(history.kept.get(tile).into_iter().flatten());
            }
        }
        Target {
            tiles: target,
            kept,
            selected_failed,
            kept_on_reselect,
        }
    }
}

/// The tile with the content `content`.
fn tile_of(spec: &Spec, content: &str) -> &'static str {
    let mut tile = None;
    for name in spec.names() {
        if let Some(found) = spec.find(name) {
            tile = Some(found.name);
        }
        if name == content {
            return tile.unwrap();
        }
    }
    unreachable!("{content} is no content of the tileset")
}

/// The tiles of a layer that draw nothing for good: a request of theirs
/// failed, or every content of theirs was built without a model.
fn draws_nothing(spec: &Spec, history: &LayerHistory) -> BTreeSet<&'static str> {
    let mut tiles = history.failed.clone();
    for content in &history.no_model {
        let tile = spec.find(tile_of(spec, content)).unwrap();
        if tile
            .content_names()
            .iter()
            .all(|c| history.no_model.contains(c))
        {
            tiles.insert(tile.name);
        }
    }
    tiles
}
