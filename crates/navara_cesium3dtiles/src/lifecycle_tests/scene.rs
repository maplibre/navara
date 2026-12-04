//! The test tileset and what the mock server answers for each path.

use navara_core::WGS84_A_64;
use navara_math::Vec3;
use serde_json::{Value, json};

pub(super) const HOST: &str = "https://example.com/";
/// Payload of every glb content; the GLB parser stores it as is.
pub(super) const GLB_BYTES: usize = 4096;

/// Every path the mock server answers, relative to [`HOST`].
pub(super) const PATHS: &[&str] = &[
    "tileset.json",
    "r.glb",
    "c0.glb",
    "c0a.glb",
    "c0b.glb",
    "c1.glb",
    "c1a.glb",
    "c1b.glb",
    "c2.glb",
    "c2a.glb",
    "c2b.glb",
    "c3.json",
    "n.glb",
    "n0.glb",
    "n1.glb",
];

/// One tile of the test tileset. Bounding spheres sit on the equator at
/// longitude 0°, `y_km` east of it.
pub(super) struct Spec {
    pub(super) name: &'static str,
    y_km: f64,
    r_km: f64,
    pub(super) geometric_error: f64,
    pub(super) add: bool,
    /// The content is `<name>.json`, a nested tileset whose root is the only
    /// child.
    pub(super) nested: bool,
    pub(super) children: Vec<Spec>,
}

fn leaf(name: &'static str, y_km: f64) -> Spec {
    Spec {
        name,
        y_km,
        r_km: 25.,
        geometric_error: 0.,
        add: false,
        nested: false,
        children: vec![],
    }
}

fn mid(name: &'static str, y_km: f64, add: bool, children: Vec<Spec>) -> Spec {
    Spec {
        name,
        y_km,
        r_km: 50.,
        geometric_error: 100.,
        add,
        nested: false,
        children,
    }
}

/// A root with four children: three REPLACE ones and a nested tileset
/// holding a REPLACE subtree. The ADD tile is `c2` under the REPLACE root
/// with `add_under_replace`, else the root itself.
pub(super) fn tileset(add_under_replace: bool) -> Spec {
    Spec {
        name: "r",
        y_km: 0.,
        r_km: 200.,
        geometric_error: 1000.,
        add: !add_under_replace,
        nested: false,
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
    }
}

impl Spec {
    pub(super) fn content_uri(&self) -> String {
        format!("{}.{}", self.name, if self.nested { "json" } else { "glb" })
    }

    pub(super) fn center(&self) -> Vec3 {
        Vec3::new(WGS84_A_64, self.y_km * 1000., 0.)
    }

    pub(super) fn radius(&self) -> f64 {
        self.r_km * 1000.
    }

    fn tile_json(&self) -> Value {
        let mut tile = json!({
            "boundingVolume": { "sphere": [WGS84_A_64, self.y_km * 1000., 0., self.radius()] },
            "geometricError": self.geometric_error,
            "refine": if self.add { "ADD" } else { "REPLACE" },
            "content": { "uri": self.content_uri() },
        });
        if !self.nested && !self.children.is_empty() {
            let mut children = vec![];
            for child in &self.children {
                children.push(child.tile_json());
            }
            tile["children"] = Value::Array(children);
        }
        tile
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
