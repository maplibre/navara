//! The test tileset and how the mock server serves it: the URL of each
//! tile's content and what the server answers for each URL. The rest of
//! the exploration names tiles, never URLs, so that another way of serving
//! a tree (implicit tiling) changes only this module.

use navara_core::WGS84_A_64;
use navara_math::Vec3;
use serde_json::{Value, json};

pub(super) const HOST: &str = "https://example.com/";
/// Payload of every glb content; the GLB parser stores it as is.
pub(super) const GLB_BYTES: usize = 4096;

/// The name failure steps give the root tileset.json, which is no tile.
pub(super) const TILESET: &str = "tileset";

/// The bounding volume of every tile of the test tileset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Volume {
    Sphere,
    /// A box flatter and narrower than the tile's sphere ([`Spec::half_axes`]):
    /// the volume the OBB paths read, and that implicit tiling subdivides.
    Box,
}

/// The variant of the test tileset a case explores.
#[derive(Clone, Copy, Debug)]
pub(super) struct Scene {
    /// The ADD tile is `c2` under the REPLACE root, else the root itself.
    pub(super) add_under_replace: bool,
    pub(super) volume: Volume,
    /// Tiles without content, as implicit tiling makes many of.
    pub(super) empty: &'static [&'static str],
    /// `c1` is the root of an implicit tree ([`implicit_c1`]).
    pub(super) implicit: bool,
    /// The subtrees of that tree give each tile a box and a geometric error
    /// other than the computed ones: [`METADATA_BOX`] and this times theirs.
    pub(super) tile_metadata: Option<f64>,
    /// A tile whose content is in a format Navara does not read (cmpt).
    /// The exploration has none: its expectation does not model them.
    pub(super) unsupported: Option<&'static str>,
    /// Every content is a b3dm, which the mock server can answer with bytes
    /// that build no model ([`super::steps::Step::NoModel`]); else a glb,
    /// whose parse always builds one.
    pub(super) b3dm: bool,
    /// Tiles with a second content, as 3D Tiles 1.1 `contents` lists them:
    /// the tile's name and the name steps give the second content.
    pub(super) two_contents: &'static [(&'static str, &'static str)],
}

impl Scene {
    pub(super) const fn spheres(add_under_replace: bool) -> Self {
        Self {
            add_under_replace,
            volume: Volume::Sphere,
            empty: &[],
            implicit: false,
            tile_metadata: None,
            unsupported: None,
            b3dm: false,
            two_contents: &[],
        }
    }
}

/// The tiles with two contents of [`Scene::two_contents`] in the
/// exploration with b3dm contents: the REPLACE root, `c1` above `c1`'s
/// close-up, and `c1a` under it.
pub(super) const TWO_CONTENTS: &[(&str, &str)] = &[("r", "rx"), ("c1", "c1x"), ("c1a", "c1ax")];

/// Where a tile of the implicit tree is.
#[derive(Clone, Copy, Debug)]
pub(super) struct Implicit {
    pub(super) level: u32,
    pub(super) x: u32,
    pub(super) y: u32,
    /// The tile is the placeholder of the subtree rooted here, whose only
    /// child is the subtree's root tile.
    pub(super) placeholder: bool,
}

/// Levels of each subtree of the implicit tree.
const SUBTREE_LEVELS: u32 = 2;
/// The `geometricError` of the implicit root tile, halved at each level.
const IMPLICIT_ERROR: f64 = 400.;
/// The size of a tile's box in the metadata over the computed one: small
/// enough that a camera spot sees a placeholder and not its subtree's root.
const METADATA_BOX: f64 = 0.5;
/// An error of the tiles in the metadata over the computed one: a subtree's
/// root has a larger one than its placeholder, and `i000` refines at the
/// initial spot, where the computed error is met.
pub(super) const LARGER_ERRORS: f64 = 3.;
/// The same, smaller than the computed one: a subtree's root and the tile
/// above its placeholder meet their errors where the placeholder does not.
/// `i000` keeps the computed one, so that it still refines.
pub(super) const SMALLER_ERRORS: f64 = 0.1;

/// One tile of the test tileset. Its volume is centered on the equator at
/// longitude 0°, `y_km` east of it.
pub(super) struct Spec {
    pub(super) name: &'static str,
    y_km: f64,
    r_km: f64,
    pub(super) volume: Volume,
    pub(super) geometric_error: f64,
    pub(super) add: bool,
    /// The content is `<name>.json`, a nested tileset whose root is the only
    /// child.
    pub(super) nested: bool,
    /// The tile has no content.
    pub(super) empty: bool,
    /// The tile's content is a cmpt, which Navara does not read.
    unsupported: bool,
    /// The tile's contents are b3dm.
    b3dm: bool,
    /// The name of the tile's second content, if it has one.
    pub(super) second: Option<&'static str>,
    pub(super) children: Vec<Spec>,
    pub(super) implicit: Option<Implicit>,
    /// The tile is of a tree whose subtrees have tile metadata.
    tile_metadata: bool,
    /// The center and half axes of a box that is not drawn from `y_km` and
    /// `r_km`: those implicit tiling subdivides.
    boxed: Option<(Vec3, [Vec3; 3])>,
}

fn leaf(name: &'static str, y_km: f64) -> Spec {
    Spec {
        name,
        y_km,
        r_km: 25.,
        volume: Volume::Sphere,
        geometric_error: 0.,
        add: false,
        nested: false,
        empty: false,
        unsupported: false,
        b3dm: false,
        second: None,
        children: vec![],
        implicit: None,
        tile_metadata: false,
        boxed: None,
    }
}

fn mid(name: &'static str, y_km: f64, add: bool, children: Vec<Spec>) -> Spec {
    Spec {
        name,
        y_km,
        r_km: 50.,
        volume: Volume::Sphere,
        geometric_error: 100.,
        add,
        nested: false,
        empty: false,
        unsupported: false,
        b3dm: false,
        second: None,
        children,
        implicit: None,
        tile_metadata: false,
        boxed: None,
    }
}

/// A root with four children: three REPLACE ones and a nested tileset
/// holding a REPLACE subtree.
pub(super) fn tileset(scene: Scene) -> Spec {
    let add_under_replace = scene.add_under_replace;
    let mut root = Spec {
        name: "r",
        y_km: 0.,
        r_km: 200.,
        volume: Volume::Sphere,
        geometric_error: 1000.,
        add: !add_under_replace,
        nested: false,
        empty: false,
        unsupported: false,
        b3dm: false,
        second: None,
        implicit: None,
        tile_metadata: false,
        boxed: None,
        children: vec![
            mid(
                "c0",
                -150.,
                false,
                vec![leaf("c0a", -175.), leaf("c0b", -125.)],
            ),
            mid(
                "c1",
                -50.,
                false,
                vec![leaf("c1a", -75.), leaf("c1b", -25.)],
            ),
            mid(
                "c2",
                50.,
                add_under_replace,
                vec![leaf("c2a", 25.), leaf("c2b", 75.)],
            ),
            Spec {
                nested: true,
                ..mid(
                    "c3",
                    150.,
                    false,
                    vec![mid(
                        "n",
                        150.,
                        false,
                        vec![leaf("n0", 125.), leaf("n1", 175.)],
                    )],
                )
            },
        ],
    };
    root.set_volume(scene.volume);
    if scene.implicit {
        let c1 = &mut root.children[1];
        *c1 = implicit_c1(c1.center(), c1.radius(), scene.tile_metadata);
    }
    for name in scene.empty {
        root.set_empty(name);
    }
    if let Some(name) = scene.unsupported {
        root.set_unsupported(name);
    }
    root.set_b3dm(scene.b3dm);
    for (name, second) in scene.two_contents {
        root.set_second(name, second);
    }
    root
}

/// A sparse implicit quadtree in place of `c1`, two levels per subtree:
/// the root subtree has three of the four tiles of level 1, one without
/// content, and two child subtrees; the one under `c1`'s close-up (spot 2)
/// has a root without content over four tiles, the other two. Each
/// tile is named after its level and coordinates, `i<level><x><y>`, and
/// each placeholder `s<level><x><y>`, the root one `c1`. With `metadata`,
/// the tiles but the placeholders have the boxes and errors of the subtree
/// metadata.
fn implicit_c1(center: Vec3, r: f64, metadata: Option<f64>) -> Spec {
    let (sin, cos) = 30_f64.to_radians().sin_cos();
    // The two horizontal axes first, which a quadtree halves.
    let axes = [
        Vec3::new(0., cos, sin) * (r * 0.7),
        Vec3::new(0., -sin, cos) * (r * 0.5),
        Vec3::new(r * 0.4, 0., 0.),
    ];
    let node = |name, (level, x, y), placeholder: bool, empty, children| {
        let scale = 0.5f64.powi(level as i32);
        let at = |i: u32| -1. + (2. * f64::from(i) + 1.) * scale;
        let (box_scale, error_scale) = match metadata {
            Some(errors) if !placeholder => (
                METADATA_BOX,
                if level == 0 { errors.max(1.) } else { errors },
            ),
            _ => (1., 1.),
        };
        Spec {
            name,
            y_km: 0.,
            r_km: 0.,
            volume: Volume::Box,
            geometric_error: IMPLICIT_ERROR * scale * error_scale,
            tile_metadata: metadata.is_some(),
            add: false,
            nested: placeholder,
            empty,
            unsupported: false,
            b3dm: false,
            second: None,
            children,
            implicit: Some(Implicit {
                level,
                x,
                y,
                placeholder,
            }),
            boxed: Some((
                center + axes[0] * at(x) + axes[1] * at(y),
                [axes[0] * scale, axes[1] * scale, axes[2]].map(|a| a * box_scale),
            )),
        }
    };
    let tile = |name, at, empty, children| node(name, at, false, empty, children);
    let leaf = |name, at| tile(name, at, false, vec![]);
    let subtree = |name, at, root| node(name, at, true, false, vec![root]);
    subtree(
        "c1",
        (0, 0, 0),
        tile(
            "i000",
            (0, 0, 0),
            false,
            vec![
                tile(
                    "i100",
                    (1, 0, 0),
                    false,
                    vec![subtree(
                        "s211",
                        (2, 1, 1),
                        tile(
                            "i211",
                            (2, 1, 1),
                            true,
                            vec![
                                leaf("i322", (3, 2, 2)),
                                leaf("i332", (3, 3, 2)),
                                leaf("i323", (3, 2, 3)),
                                leaf("i333", (3, 3, 3)),
                            ],
                        ),
                    )],
                ),
                tile("i110", (1, 1, 0), true, vec![]),
                tile(
                    "i101",
                    (1, 0, 1),
                    false,
                    vec![subtree(
                        "s202",
                        (2, 0, 2),
                        tile(
                            "i202",
                            (2, 0, 2),
                            false,
                            vec![leaf("i304", (3, 0, 4)), leaf("i315", (3, 1, 5))],
                        ),
                    )],
                ),
            ],
        ),
    )
}

impl Spec {
    fn content_uri(&self) -> String {
        match self.implicit {
            Some(Implicit {
                level,
                x,
                y,
                placeholder: true,
            }) => format!("c1/subtrees/{level}.{x}.{y}.subtree"),
            Some(Implicit { level, x, y, .. }) => format!("c1/content/{level}/{x}/{y}.glb"),
            None if self.unsupported => format!("{}.cmpt", self.name),
            None if self.nested => format!("{}.json", self.name),
            None => format!("{}.{}", self.name, self.format()),
        }
    }

    fn format(&self) -> &'static str {
        if self.b3dm { "b3dm" } else { "glb" }
    }

    /// The URI of the second content, if the tile has one.
    fn second_uri(&self) -> Option<String> {
        self.second
            .map(|second| format!("{second}.{}", self.format()))
    }

    /// The names of the tile's contents: its own, then its second
    /// content's.
    pub(super) fn content_names(&self) -> Vec<&'static str> {
        let mut names = vec![self.name];
        names.extend(self.second);
        names
    }

    fn set_b3dm(&mut self, b3dm: bool) {
        self.b3dm = b3dm && self.implicit.is_none();
        for child in &mut self.children {
            child.set_b3dm(b3dm);
        }
    }

    fn set_second(&mut self, name: &str, second: &'static str) {
        if self.name == name {
            self.second = Some(second);
        }
        for child in &mut self.children {
            child.set_second(name, second);
        }
    }

    fn has_two_contents(&self) -> bool {
        self.second.is_some() || self.children.iter().any(Spec::has_two_contents)
    }

    fn set_empty(&mut self, name: &str) {
        self.empty |= self.name == name;
        for child in &mut self.children {
            child.set_empty(name);
        }
    }

    fn set_unsupported(&mut self, name: &str) {
        self.unsupported |= self.name == name;
        for child in &mut self.children {
            child.set_unsupported(name);
        }
    }

    fn set_volume(&mut self, volume: Volume) {
        if self.boxed.is_some() {
            return;
        }
        self.volume = volume;
        for child in &mut self.children {
            child.set_volume(volume);
        }
    }

    pub(super) fn center(&self) -> Vec3 {
        if let Some((center, _)) = self.boxed {
            return center;
        }
        Vec3::new(WGS84_A_64, self.y_km * 1000., 0.)
    }

    pub(super) fn radius(&self) -> f64 {
        self.r_km * 1000.
    }

    /// The half axes of the box, 0.4, 0.7 and 0.5 times the sphere's
    /// radius: up, then two turned 30° from east and north about it, so
    /// that both reach toward the side planes of a camera looking down.
    pub(super) fn half_axes(&self) -> [Vec3; 3] {
        if let Some((_, axes)) = self.boxed {
            return axes;
        }
        let r = self.radius();
        let (sin, cos) = 30_f64.to_radians().sin_cos();
        [
            Vec3::new(r * 0.4, 0., 0.),
            Vec3::new(0., cos, sin) * (r * 0.7),
            Vec3::new(0., -sin, cos) * (r * 0.5),
        ]
    }

    fn volume_json(&self) -> Value {
        let c = self.center();
        match self.volume {
            Volume::Sphere => json!({ "sphere": [c.x, c.y, c.z, self.radius()] }),
            Volume::Box => {
                let mut array = vec![c.x, c.y, c.z];
                for axis in self.half_axes() {
                    array.extend([axis.x, axis.y, axis.z]);
                }
                json!({ "box": array })
            }
        }
    }

    fn tile_json(&self) -> Value {
        let mut tile = json!({
            "boundingVolume": self.volume_json(),
            "geometricError": self.geometric_error,
            "refine": if self.add { "ADD" } else { "REPLACE" },
        });
        if let Some(Implicit { level: 0, .. }) = self.implicit {
            tile["content"] = json!({ "uri": "c1/content/{level}/{x}/{y}.glb" });
            tile["implicitTiling"] = json!({
                "subdivisionScheme": "QUADTREE",
                "subtreeLevels": SUBTREE_LEVELS,
                "availableLevels": 4,
                "subtrees": { "uri": "c1/subtrees/{level}.{x}.{y}.subtree" },
            });
        } else if let Some(second) = self.second_uri() {
            tile["contents"] = json!([{ "uri": self.content_uri() }, { "uri": second }]);
        } else if !self.empty {
            tile["content"] = json!({ "uri": self.content_uri() });
        }
        if !self.nested && !self.children.is_empty() {
            let mut children = vec![];
            for child in &self.children {
                children.push(child.tile_json());
            }
            tile["children"] = Value::Array(children);
        }
        tile
    }

    /// The tile without content, if any.
    pub(super) fn empty_tile(&self) -> Option<&Spec> {
        if self.empty {
            return Some(self);
        }
        self.children.iter().find_map(Spec::empty_tile)
    }

    pub(super) fn find(&self, name: &str) -> Option<&Spec> {
        if self.name == name {
            return Some(self);
        }
        for child in &self.children {
            if let Some(found) = child.find(name) {
                return Some(found);
            }
        }
        None
    }

    /// The tiles above `name`, nearest first.
    pub(super) fn ancestors(&self, name: &str) -> Option<Vec<&Spec>> {
        if self.name == name {
            return Some(vec![]);
        }
        for child in &self.children {
            if let Some(mut ancestors) = child.ancestors(name) {
                ancestors.push(self);
                return Some(ancestors);
            }
        }
        None
    }

    /// The URL of the content of the tile `name`, of the second content
    /// `name`, or of the root tileset.json for [`TILESET`].
    pub(super) fn url_of(&self, name: &str) -> String {
        if name == TILESET {
            return format!("{HOST}tileset.json");
        }
        if let Some(tile) = self.find(name) {
            return format!("{HOST}{}", tile.content_uri());
        }
        let uri = self.find_second(name).unwrap().second_uri().unwrap();
        format!("{HOST}{uri}")
    }

    /// The tile whose second content is `name`.
    fn find_second(&self, name: &str) -> Option<&Spec> {
        if self.second == Some(name) {
            return Some(self);
        }
        self.children.iter().find_map(|c| c.find_second(name))
    }

    /// The tile whose content is at `url`; `None` for the root tileset.json.
    pub(super) fn tile_at(&self, url: &str) -> Option<&Spec> {
        self.tile_of_content(url.strip_prefix(HOST).unwrap())
    }

    /// The tile one of whose contents is at `uri`, relative to the host.
    pub(super) fn tile_of_content(&self, uri: &str) -> Option<&Spec> {
        if !self.empty && (self.content_uri() == uri || self.second_uri().is_some_and(|s| s == uri))
        {
            return Some(self);
        }
        self.children.iter().find_map(|c| c.tile_of_content(uri))
    }

    /// The name of the content at `url`: its tile's, or its second
    /// content's; `None` for the root tileset.json.
    pub(super) fn content_at(&self, url: &str) -> Option<&'static str> {
        let tile = self.tile_at(url)?;
        let uri = url.strip_prefix(HOST).unwrap();
        if tile.second_uri().is_some_and(|s| s == uri) {
            return tile.second;
        }
        Some(tile.name)
    }

    /// [`TILESET`], then every tile depth first, each followed by its
    /// second content: what a failure step names.
    pub(super) fn names(&self) -> Vec<&'static str> {
        fn walk(spec: &Spec, out: &mut Vec<&'static str>) {
            out.push(spec.name);
            out.extend(spec.second);
            for child in &spec.children {
                walk(child, out);
            }
        }
        let mut names = vec![TILESET];
        walk(self, &mut names);
        names
    }

    /// The b3dm contents: the names [`super::steps::Step::NoModel`] picks
    /// from.
    pub(super) fn b3dm_names(&self) -> Vec<&'static str> {
        let mut names = vec![];
        for name in self.names() {
            let tile = self.find(name).or_else(|| self.find_second(name));
            if tile.is_some_and(|t| t.b3dm && !t.nested && !t.empty) {
                names.push(name);
            }
        }
        names
    }

    /// The payload the mock server returns for `url`.
    pub(super) fn payload(&self, url: &str) -> Vec<u8> {
        let path = url.strip_prefix(HOST).unwrap();
        let version = if self.has_two_contents() {
            "1.1"
        } else {
            "1.0"
        };
        if path == "tileset.json" {
            return tileset_json(version, self.geometric_error * 2., self);
        }
        if let Some(name) = path.strip_suffix(".json") {
            let tile = self.find(name).unwrap();
            return tileset_json(version, tile.geometric_error, &tile.children[0]);
        }
        if path.ends_with(".subtree") {
            return subtree_bytes(self.tile_of_content(path).unwrap());
        }
        if path.ends_with(".b3dm") {
            return b3dm_bytes();
        }
        vec![0; GLB_BYTES]
    }
}

/// A b3dm of [`GLB_BYTES`] bytes without features: an empty feature and
/// batch table around a glb whose JSON chunk holds only the asset, padded.
fn b3dm_bytes() -> Vec<u8> {
    const HEADER: usize = 28;
    let mut chunk = serde_json::to_vec(&json!({ "asset": { "version": "2.0" } })).unwrap();
    chunk.resize(chunk.len().next_multiple_of(4), b' ');
    let mut glb = b"glTF".to_vec();
    glb.extend(2u32.to_le_bytes());
    glb.extend(((12 + 8 + chunk.len()) as u32).to_le_bytes());
    glb.extend((chunk.len() as u32).to_le_bytes());
    glb.extend(0x4E4F_534Au32.to_le_bytes());
    glb.extend(chunk);
    let mut feature_table = serde_json::to_vec(&json!({ "BATCH_LENGTH": 0 })).unwrap();
    feature_table.resize(
        (HEADER + feature_table.len()).next_multiple_of(8) - HEADER,
        b' ',
    );
    let mut bytes = b"b3dm".to_vec();
    bytes.extend(1u32.to_le_bytes());
    bytes.extend((GLB_BYTES as u32).to_le_bytes());
    for len in [feature_table.len(), 0, 0, 0] {
        bytes.extend((len as u32).to_le_bytes());
    }
    bytes.extend(feature_table);
    bytes.extend(glb);
    bytes.resize(GLB_BYTES, 0);
    bytes
}

/// The binary subtree of the placeholder `placeholder`, its bitstreams
/// written from the tiles under it: bit 0 is the subtree's root, bits 1 to
/// 4 the tiles of the next level, and child subtree `4 * a + b` the child
/// `b` of the root's child `a`, child `x + 2y` having coordinates `x`
/// and `y` within its parent's. The rows of the tile metadata are those of
/// the available tiles, in the order of their bits.
fn subtree_bytes(placeholder: &Spec) -> Vec<u8> {
    let child_index = |spec: &Spec| {
        let at = spec.implicit.unwrap();
        (at.x & 1) + 2 * (at.y & 1)
    };
    let root = &placeholder.children[0];
    let (mut tiles, mut contents, mut child_subtrees) = (1u8, u8::from(!root.empty), 0u16);
    for child in &root.children {
        let a = child_index(child);
        tiles |= 1 << (1 + a);
        contents |= u8::from(!child.empty) << (1 + a);
        for grandchild in &child.children {
            child_subtrees |= 1 << (4 * a + child_index(grandchild));
        }
    }
    let mut metadata = vec![];
    if placeholder.tile_metadata {
        let mut rows: Vec<_> = root.children.iter().collect();
        rows.sort_by_key(|child| child_index(child));
        rows.insert(0, root);
        for spec in &rows {
            metadata.extend(spec.center().to_array());
            metadata.extend(spec.half_axes().iter().flat_map(|a| a.to_array()));
        }
        metadata.extend(rows.iter().map(|spec| spec.geometric_error));
    }
    let boxes = metadata.len() / 13 * 12 * 8;
    let binary = 8 + metadata.len() * 8;
    let mut json = json!({
        "buffers": [{ "byteLength": binary }],
        "bufferViews": [
            { "buffer": 0, "byteOffset": 0, "byteLength": 1 },
            { "buffer": 0, "byteOffset": 1, "byteLength": 1 },
            { "buffer": 0, "byteOffset": 2, "byteLength": 2 },
            { "buffer": 0, "byteOffset": 8, "byteLength": boxes },
            { "buffer": 0, "byteOffset": 8 + boxes, "byteLength": binary - 8 - boxes },
        ],
        "tileAvailability": { "bitstream": 0 },
        "contentAvailability": [{ "bitstream": 1 }],
        "childSubtreeAvailability": { "bitstream": 2 },
    });
    if placeholder.tile_metadata {
        json["tileMetadata"] = json!(0);
        json["propertyTables"] = json!([{
            "class": "tile",
            "count": metadata.len() / 13,
            "properties": { "box": { "values": 3 }, "error": { "values": 4 } },
        }]);
    }
    let mut json = serde_json::to_vec(&json).unwrap();
    json.resize(json.len().next_multiple_of(8), b' ');
    let mut bytes = b"subt".to_vec();
    bytes.extend(1u32.to_le_bytes());
    bytes.extend((json.len() as u64).to_le_bytes());
    bytes.extend((binary as u64).to_le_bytes());
    bytes.extend(json);
    bytes.extend([tiles, contents]);
    bytes.extend(child_subtrees.to_le_bytes());
    bytes.extend([0; 4]);
    bytes.extend(metadata.iter().flat_map(|v| v.to_le_bytes()));
    bytes
}

fn tileset_json(version: &str, geometric_error: f64, root: &Spec) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "asset": { "version": version },
        "geometricError": geometric_error,
        "schema": {
            "id": "tiles",
            "classes": { "tile": { "properties": {
                "box": {
                    "type": "SCALAR",
                    "componentType": "FLOAT64",
                    "array": true,
                    "count": 12,
                    "semantic": "TILE_BOUNDING_BOX",
                },
                "error": {
                    "type": "SCALAR",
                    "componentType": "FLOAT64",
                    "semantic": "TILE_GEOMETRIC_ERROR",
                },
            } } },
        },
        "root": root.tile_json(),
    }))
    .unwrap()
}
