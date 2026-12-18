//! The tileset of one model's instances.

use navara_core::{Degrees, LLE, WGS84_64, east_north_up_to_fixed_frame, xyz_to_vec3};
use navara_math::{Mat4, Vec3};
use navara_parser::scatter::unit_draw;
use serde_json::{Map, Value, json};

use crate::input::{Instance, RANK_SALT};
use crate::model::Model;
use crate::properties::PropertyColumn;
use crate::quadtree::{LodTree, QuadNode, area_meters, build_quadtree, root_bounds};
use crate::tile::{Placed, build_tile_glb};

const EARTH_RADIUS: f64 = 6_378_137.0;
pub(crate) const GENERATOR: &str = "navara-scatter-tiles";

/// `[west, south, east, north, min height, max height]`, in radians and meters.
pub type Region = [f64; 6];

pub(crate) fn ecef(lng: f64, lat: f64, height: f64) -> Vec3 {
    xyz_to_vec3(WGS84_64.lle_to_xyz(LLE::<f64, Degrees>::from_float(lng, lat, height).rad()))
}

fn enu_frame(lng: f64, lat: f64) -> Mat4 {
    east_north_up_to_fixed_frame(ecef(lng, lat, 0.0), WGS84_64)
}

pub(crate) fn union_region(regions: impl IntoIterator<Item = Region>) -> Region {
    regions
        .into_iter()
        .reduce(|a, b| {
            [
                a[0].min(b[0]),
                a[1].min(b[1]),
                a[2].max(b[2]),
                a[3].max(b[3]),
                a[4].min(b[4]),
                a[5].max(b[5]),
            ]
        })
        .expect("a tileset holds at least one instance")
}

/// A built tileset: its `tileset.json` and its counts.
pub struct BuiltTileset {
    pub json: Value,
    pub region: Region,
    pub tiles: usize,
    pub levels: u32,
}

struct Builder<'a> {
    instances: &'a [&'a Instance],
    scale: Vec<f64>,
    /// The model's levels of detail, finest first.
    levels: &'a [Model],
    /// Top and reach of the model at any level (see `Model`).
    height: f64,
    radius: f64,
    columns: &'a [PropertyColumn],
    properties: &'a [Map<String, Value>],
    directory: &'a str,
    files: &'a mut Vec<(String, Vec<u8>)>,
    tiles: usize,
    depth: u32,
}

impl Builder<'_> {
    fn region(&self, subtree: &[usize]) -> Region {
        let (mut w, mut s, mut e, mut n) = (180f64, 90f64, -180f64, -90f64);
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for &i in subtree {
            let t = self.instances[i];
            // A negative size draws the model mirrored.
            let scale = self.scale[i];
            let reach = (self.radius * scale.abs() / EARTH_RADIUS).to_degrees();
            let reach_lng = reach / t.lat.to_radians().cos();
            (w, e) = (w.min(t.lng - reach_lng), e.max(t.lng + reach_lng));
            (s, n) = (s.min(t.lat - reach), n.max(t.lat + reach));
            let top = t.height + self.height * scale;
            lo = lo.min(t.height.min(top));
            hi = hi.max(t.height.max(top));
        }
        // A reach past the antimeridian or a pole is cut at it.
        [
            w.max(-180.0).to_radians(),
            s.max(-90.0).to_radians(),
            e.min(180.0).to_radians(),
            n.min(90.0).to_radians(),
            lo,
            hi,
        ]
    }

    fn tile(&mut self, node: &QuadNode, parent_frame: Mat4) -> Value {
        self.depth = self.depth.max(node.level + 1);
        let [w, s, e, n] = node.bounds;
        let frame = enu_frame((w + e) / 2.0, (s + n) / 2.0);
        let mut json = json!({
            "transform": (parent_frame.inverse() * frame).to_cols_array(),
            "boundingVolume": { "region": self.region(&node.subtree) },
            "geometricError": node.geometric_error,
        });
        if !node.content.is_empty() {
            let to_local = frame.inverse();
            let placed: Vec<Placed> = node
                .content
                .iter()
                .map(|&i| {
                    let t = self.instances[i];
                    Placed {
                        position: to_local.transform_point3(ecef(t.lng, t.lat, t.height)),
                        yaw: t.yaw,
                        scale: self.scale[i],
                        feature: t.feature,
                    }
                })
                .collect();
            let uri = format!("{}/{}_{}.glb", node.level, node.x, node.y);
            let glb = build_tile_glb(
                &self.levels[node.lod],
                &placed,
                self.columns,
                self.properties,
            );
            self.files.push((format!("{}/{uri}", self.directory), glb));
            json["content"] = json!({ "uri": uri });
            self.tiles += 1;
        }
        if !node.children.is_empty() {
            json["children"] =
                Value::Array(node.children.iter().map(|c| self.tile(c, frame)).collect());
        }
        json
    }
}

/// The tileset of one model's instances, its tiles written into `files`
/// under `directory`. `levels` are the model's levels of detail, finest first,
/// with their `triangles`: with more than one, far tiles draw the coarser.
#[allow(clippy::too_many_arguments)]
pub fn model_tileset(
    instances: &[&Instance],
    levels: &[Model],
    triangles: &[usize],
    columns: &[PropertyColumn],
    properties: &[Map<String, Value>],
    max_per_tile: usize,
    directory: &str,
    files: &mut Vec<(String, Vec<u8>)>,
) -> BuiltTileset {
    // Sizes are those of the finest level, whichever level draws.
    let model = &levels[0];
    let lng: Vec<f64> = instances.iter().map(|t| t.lng).collect();
    let lat: Vec<f64> = instances.iter().map(|t| t.lat).collect();
    let rank: Vec<f64> = instances
        .iter()
        .map(|t| unit_draw(t.seed, RANK_SALT))
        .collect();
    let extent: Vec<f64> = instances
        .iter()
        .map(|t| (t.size / model.height).abs() * model.height.max(2.0 * model.radius))
        .collect();
    let bounds = root_bounds(&lng, &lat);
    let (root, refine) = if levels.len() > 1 {
        let size: Vec<f64> = instances.iter().map(|t| t.size.abs()).collect();
        let tree = LodTree {
            lng: &lng,
            lat: &lat,
            rank: &rank,
            size: &size,
            extent: &extent,
            triangles,
            max_per_node: max_per_tile,
        };
        (tree.build(bounds), "REPLACE")
    } else {
        let root = build_quadtree(&lng, &lat, &rank, &extent, bounds, max_per_tile);
        (root, "ADD")
    };
    let mut builder = Builder {
        instances,
        scale: instances.iter().map(|t| t.size / model.height).collect(),
        levels,
        height: levels.iter().map(|m| m.height).fold(0.0, f64::max),
        radius: levels.iter().map(|m| m.radius).fold(0.0, f64::max),
        columns,
        properties,
        directory,
        files,
        tiles: 0,
        depth: 0,
    };
    // The root's transform is relative to the identity.
    let mut root_json = builder.tile(&root, Mat4::IDENTITY);
    root_json["refine"] = json!(refine);
    let region = builder.region(&root.subtree);
    let json = json!({
        "asset": { "version": "1.1", "generator": GENERATOR },
        // The error with nothing drawn: the area's own size, and at least
        // its largest instance.
        "geometricError": extent
            .iter()
            .copied()
            .fold(area_meters(root.bounds).sqrt(), f64::max),
        "root": root_json,
    });
    BuiltTileset {
        json,
        region,
        tiles: builder.tiles,
        levels: builder.depth,
    }
}
