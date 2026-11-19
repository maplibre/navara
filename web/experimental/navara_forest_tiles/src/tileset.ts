import type { GltfJson } from "./glb";
import {
  ecef,
  enuFrame,
  invertRigid,
  multiply,
  transformPoint,
  type Mat4,
} from "./math";
import { prepareTreeModel, type TreeModel } from "./model";
import { propertyColumns, type PropertyColumn } from "./properties";
import {
  buildQuadtree,
  rootBounds,
  areaMeters,
  type QuadNode,
} from "./quadtree";
import { buildTileGlb, type PlacedTree } from "./tile";

/** One tree of the input. */
export type TreeInput = {
  lng: number;
  lat: number;
  /** Ellipsoidal height of the foot of the tree in meters. */
  height: number;
  /** Key of the tree's model. */
  species: string;
  /** Height of the tree in meters; the model's own height when absent. */
  size?: number;
  /** Heading in radians, counterclockwise seen from above; a stable random
   * heading from the position when absent. */
  yaw?: number;
  properties: Record<string, unknown>;
};

export type TreeTilesOptions = {
  /** Most trees in one tile. Default 2000. */
  maxTreesPerTile?: number;
  /** Per-tree properties to keep: input keys, or property ids mapped to
   * input keys. Default every key. */
  properties?: readonly string[] | Readonly<Record<string, string>>;
};

export type SpeciesTileset = {
  species: string;
  /** Directory of its tileset, relative to the output. */
  directory: string;
  trees: number;
  tiles: number;
  levels: number;
};

export type TreeTiles = {
  /** Output files by path relative to the output directory, the root
   * `tileset.json` among them. */
  files: Map<string, Uint8Array>;
  species: SpeciesTileset[];
  properties: PropertyColumn[];
};

const RADIANS = Math.PI / 180;
const EARTH_RADIUS = 6_378_137;
const encoder = new TextEncoder();

/** A stable number in [0, 1) from a position and a seed. */
function hash01(lng: number, lat: number, seed: number): number {
  const words = new Uint32Array(new Float64Array([lng, lat]).buffer);
  let h = 0x811c9dc5 ^ seed;
  for (const word of words) {
    h = Math.imul(h ^ word, 0x01000193);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12;
  }
  return (h >>> 0) / 2 ** 32;
}

type Region = [number, number, number, number, number, number];

function unionRegion(regions: Region[]): Region {
  return regions.reduce((a, b) => [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
    Math.min(a[4], b[4]),
    Math.max(a[5], b[5]),
  ]);
}

/** The tileset of one species' trees. */
function speciesTileset(
  trees: readonly TreeInput[],
  model: TreeModel,
  columns: readonly PropertyColumn[],
  maxPerTile: number,
  files: Map<string, Uint8Array>,
  directory: string,
): { json: GltfJson; tiles: number; levels: number } {
  const lng = trees.map((t) => t.lng);
  const lat = trees.map((t) => t.lat);
  const rank = trees.map((t) => hash01(t.lng, t.lat, 1));
  const scale = trees.map((t) => (t.size ? t.size / model.height : 1));
  const root = buildQuadtree(lng, lat, rank, rootBounds(lng, lat), maxPerTile);

  let tiles = 0;
  let levels = 0;
  const region = (subtree: number[]): Region => {
    let [w, s, e, n, lo, hi] = [180, 90, -180, -90, Infinity, -Infinity];
    for (const i of subtree) {
      const t = trees[i];
      const reach = (model.radius * scale[i]) / EARTH_RADIUS / RADIANS;
      const reachLng = reach / Math.cos(t.lat * RADIANS);
      [w, e] = [Math.min(w, t.lng - reachLng), Math.max(e, t.lng + reachLng)];
      [s, n] = [Math.min(s, t.lat - reach), Math.max(n, t.lat + reach)];
      lo = Math.min(lo, t.height);
      hi = Math.max(hi, t.height + model.height * scale[i]);
    }
    return [w * RADIANS, s * RADIANS, e * RADIANS, n * RADIANS, lo, hi];
  };

  const tile = (node: QuadNode, parentFrame: Mat4): GltfJson => {
    levels = Math.max(levels, node.level + 1);
    const [w, s, e, n] = node.bounds;
    const frame = enuFrame((w + e) / 2, (s + n) / 2);
    const toLocal = invertRigid(frame);
    const json: GltfJson = {
      transform: multiply(invertRigid(parentFrame), frame),
      boundingVolume: { region: region(node.subtree) },
      geometricError: node.geometricError,
    };
    if (node.content.length > 0) {
      const placed: PlacedTree[] = node.content.map((i) => {
        const t = trees[i];
        return {
          position: transformPoint(toLocal, ecef(t.lng, t.lat, t.height)),
          yaw: t.yaw ?? hash01(t.lng, t.lat, 2) * 2 * Math.PI,
          scale: scale[i],
          properties: t.properties,
        };
      });
      const uri = `${node.level}/${node.x}_${node.y}.glb`;
      files.set(`${directory}/${uri}`, buildTileGlb(model, placed, columns));
      json.content = { uri };
      tiles++;
    }
    if (node.children.length > 0) {
      json.children = node.children.map((child) => tile(child, frame));
    }
    return json;
  };

  // The root's transform is relative to the identity.
  const rootJson = tile(root, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  rootJson.refine = "ADD";
  const json = {
    asset: { version: "1.1", generator: "navara-forest-tiles" },
    // The error with nothing drawn: the forest's own size.
    geometricError: Math.sqrt(areaMeters(root.bounds)),
    root: rootJson,
  };
  return { json, tiles, levels };
}

/**
 * Builds a 3D Tiles 1.1 tileset of instanced trees: one tileset per species,
 * of that species' model instanced with `EXT_mesh_gpu_instancing`, under a
 * root `tileset.json` that holds them all. `models` maps species keys to
 * GLB files (see `prepareTreeModel`).
 */
export function buildTreeTiles(
  trees: readonly TreeInput[],
  models: Readonly<Record<string, Uint8Array>>,
  options: TreeTilesOptions = {},
): TreeTiles {
  const maxPerTile = options.maxTreesPerTile ?? 2000;
  if (!(maxPerTile >= 1)) throw new Error("maxTreesPerTile must be at least 1");
  const bySpecies = new Map<string, TreeInput[]>();
  for (const tree of trees) {
    const list = bySpecies.get(tree.species) ?? [];
    list.push(tree);
    bySpecies.set(tree.species, list);
  }
  const unknown = [...bySpecies.keys()].filter((key) => !(key in models));
  if (unknown.length > 0) {
    throw new Error(`no model for species: ${unknown.join(", ")}`);
  }
  if (bySpecies.size === 0) throw new Error("no trees");

  const columns = propertyColumns(trees, options.properties);
  const files = new Map<string, Uint8Array>();
  const species: SpeciesTileset[] = [];
  const children: GltfJson[] = [];
  [...bySpecies].forEach(([key, list], index) => {
    const directory = /^[A-Za-z0-9_-]+$/.test(key) ? key : `species-${index}`;
    const model = prepareTreeModel(models[key]);
    const built = speciesTileset(
      list,
      model,
      columns,
      maxPerTile,
      files,
      directory,
    );
    files.set(
      `${directory}/tileset.json`,
      encoder.encode(JSON.stringify(built.json)),
    );
    children.push({
      boundingVolume: built.json.root.boundingVolume,
      geometricError: built.json.geometricError,
      content: { uri: `${directory}/tileset.json` },
    });
    species.push({
      species: key,
      directory,
      trees: list.length,
      tiles: built.tiles,
      levels: built.levels,
    });
  });

  const geometricError = Math.max(...children.map((c) => c.geometricError));
  const root = {
    asset: { version: "1.1", generator: "navara-forest-tiles" },
    geometricError,
    root: {
      boundingVolume: {
        region: unionRegion(children.map((c) => c.boundingVolume.region)),
      },
      geometricError,
      refine: "ADD",
      children,
    },
  };
  files.set("tileset.json", encoder.encode(JSON.stringify(root)));
  return { files, species, properties: columns };
}
