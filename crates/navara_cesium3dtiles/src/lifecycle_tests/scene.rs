//! The test tileset and how the mock server serves it: the URL of each
//! tile's content and what the server answers for each URL. The rest of
//! the exploration names tiles, never URLs, so that another way of serving
//! the same tree (implicit tiling) changes only this module.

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
    /// A tile without content, as implicit tiling makes many of.
    pub(super) empty: Option<&'static str>,
}

impl Scene {
    pub(super) const fn spheres(add_under_replace: bool) -> Self {
        Self {
            add_under_replace,
            volume: Volume::Sphere,
            empty: None,
        }
    }
}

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
    pub(super) children: Vec<Spec>,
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
        children: vec![],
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
        children,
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
    if let Some(name) = scene.empty {
        root.set_empty(name);
    }
    root
}

impl Spec {
    fn content_uri(&self) -> String {
        format!("{}.{}", self.name, if self.nested { "json" } else { "glb" })
    }

    fn set_empty(&mut self, name: &str) {
        self.empty |= self.name == name;
        for child in &mut self.children {
            child.set_empty(name);
        }
    }

    fn set_volume(&mut self, volume: Volume) {
        self.volume = volume;
        for child in &mut self.children {
            child.set_volume(volume);
        }
    }

    pub(super) fn center(&self) -> Vec3 {
        Vec3::new(WGS84_A_64, self.y_km * 1000., 0.)
    }

    pub(super) fn radius(&self) -> f64 {
        self.r_km * 1000.
    }

    /// The half axes of the box, 0.4, 0.7 and 0.5 times the sphere's
    /// radius: up, then two turned 30° from east and north about it, so
    /// that both reach toward the side planes of a camera looking down.
    pub(super) fn half_axes(&self) -> [Vec3; 3] {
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
        if !self.empty {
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

    /// The URL of the content of the tile `name`, or of the root
    /// tileset.json for [`TILESET`].
    pub(super) fn url_of(&self, name: &str) -> String {
        if name == TILESET {
            return format!("{HOST}tileset.json");
        }
        format!("{HOST}{}", self.find(name).unwrap().content_uri())
    }

    /// The tile whose content is at `url`; `None` for the root tileset.json.
    pub(super) fn tile_at(&self, url: &str) -> Option<&Spec> {
        self.tile_of_content(url.strip_prefix(HOST).unwrap())
    }

    /// The tile whose content the tileset JSON names `uri`.
    pub(super) fn tile_of_content(&self, uri: &str) -> Option<&Spec> {
        let (name, _) = uri.rsplit_once('.')?;
        self.find(name).filter(|tile| tile.content_uri() == uri)
    }

    /// [`TILESET`], then every tile depth first: what a failure step names.
    pub(super) fn names(&self) -> Vec<&'static str> {
        fn walk(spec: &Spec, out: &mut Vec<&'static str>) {
            out.push(spec.name);
            for child in &spec.children {
                walk(child, out);
            }
        }
        let mut names = vec![TILESET];
        walk(self, &mut names);
        names
    }

    /// The payload the mock server returns for `url`.
    pub(super) fn payload(&self, url: &str) -> Vec<u8> {
        let path = url.strip_prefix(HOST).unwrap();
        if path == "tileset.json" {
            return tileset_json(self.geometric_error * 2., self);
        }
        if let Some(name) = path.strip_suffix(".json") {
            let tile = self.find(name).unwrap();
            return tileset_json(tile.geometric_error, &tile.children[0]);
        }
        vec![0; GLB_BYTES]
    }
}

fn tileset_json(geometric_error: f64, root: &Spec) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "asset": { "version": "1.0" },
        "geometricError": geometric_error,
        "root": root.tile_json(),
    }))
    .unwrap()
}
