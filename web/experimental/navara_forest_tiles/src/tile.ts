import { BinWriter, writeGlb, type GltfJson } from "./glb";
import {
  quatMultiply,
  quatRotate,
  quatYaw,
  type Quat,
  type Vec3,
} from "./math";
import type { TreeModel } from "./model";
import {
  propertyClass,
  writePropertyTable,
  type PropertyColumn,
} from "./properties";

/** A tree placed in a tile's east-north-up frame. */
export type PlacedTree = {
  /** East, north, up in meters from the tile's origin. */
  position: Vec3;
  /** Heading in radians, counterclockwise seen from above. */
  yaw: number;
  /** Uniform scale of the model. */
  scale: number;
  properties: Record<string, unknown>;
};

const FLOAT = 5126;

const addUnique = (list: string[] | undefined, ...names: string[]) => [
  ...new Set([...(list ?? []), ...names]),
];

/**
 * A tile's GLB: the model's own JSON and BIN as they are, with its scene
 * replaced by one instanced node per model part (`EXT_mesh_gpu_instancing`).
 * The instance index is the feature ID (`EXT_instance_features`), which
 * indexes the trees' property table (`EXT_structural_metadata`).
 */
export function buildTileGlb(
  model: TreeModel,
  trees: readonly PlacedTree[],
  columns: readonly PropertyColumn[],
): Uint8Array {
  const json: GltfJson = structuredClone(model.glb.json);
  const bin = new BinWriter(model.glb.bin);
  const bufferViews: GltfJson[] = (json.bufferViews ??= []);
  const accessors: GltfJson[] = (json.accessors ??= []);
  const accessor = (data: Float32Array, type: "VEC3" | "VEC4") => {
    const byteOffset = bin.push(new Uint8Array(data.buffer), 4);
    bufferViews.push({ buffer: 0, byteOffset, byteLength: data.byteLength });
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: FLOAT,
      count: trees.length,
      type,
    });
    return accessors.length - 1;
  };

  // glTF is Y up: east is +X, up is +Y, north is -Z.
  const yawOf = trees.map((tree) => quatYaw(tree.yaw));
  const hasProperties = columns.length > 0;
  const featureIds = {
    featureIds: [
      {
        featureCount: trees.length,
        ...(hasProperties && { propertyTable: 0 }),
      },
    ],
  };
  json.nodes = model.parts.map((part) => {
    const translation = new Float32Array(trees.length * 3);
    const rotation = new Float32Array(trees.length * 4);
    const scale = new Float32Array(trees.length * 3);
    trees.forEach((tree, i) => {
      const [e, n, u] = tree.position;
      const offset = quatRotate(yawOf[i], part.t);
      translation.set(
        [
          e + tree.scale * offset[0],
          u + tree.scale * offset[1],
          -n + tree.scale * offset[2],
        ],
        i * 3,
      );
      rotation.set(quatMultiply(yawOf[i], part.q) as Quat, i * 4);
      scale.set(
        part.s.map((s) => s * tree.scale),
        i * 3,
      );
    });
    return {
      mesh: part.mesh,
      extensions: {
        EXT_mesh_gpu_instancing: {
          attributes: {
            TRANSLATION: accessor(translation, "VEC3"),
            ROTATION: accessor(rotation, "VEC4"),
            SCALE: accessor(scale, "VEC3"),
          },
        },
        EXT_instance_features: featureIds,
      },
    };
  });
  json.scenes = [{ nodes: json.nodes.map((_: unknown, i: number) => i) }];
  json.scene = 0;
  delete json.animations;

  const extensions = ["EXT_mesh_gpu_instancing", "EXT_instance_features"];
  if (hasProperties) {
    extensions.push("EXT_structural_metadata");
    json.extensions = {
      ...json.extensions,
      EXT_structural_metadata: {
        schema: { id: "trees", classes: { tree: propertyClass(columns) } },
        propertyTables: [
          {
            class: "tree",
            count: trees.length,
            properties: writePropertyTable(columns, trees, bin, bufferViews),
          },
        ],
      },
    };
  }
  json.extensionsUsed = addUnique(json.extensionsUsed, ...extensions);
  json.extensionsRequired = addUnique(
    json.extensionsRequired,
    "EXT_mesh_gpu_instancing",
  );
  json.buffers = [{ byteLength: bin.length }];
  return writeGlb(json, bin.bytes());
}
