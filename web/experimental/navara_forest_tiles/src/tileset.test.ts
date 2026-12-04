import { describe, expect, it } from "vitest";

import { triangleModel } from "./__fixtures__/triangleModel";
import { parseGlb, type GltfJson } from "./glb";
import { ecef, multiply, transformPoint, type Mat4 } from "./math";
import { buildTreeTiles, type TreeInput } from "./tileset";

const decoder = new TextDecoder();

const trees: TreeInput[] = Array.from({ length: 40 }, (_, i) => ({
  lng: 139.75 + (i % 7) * 2e-4,
  lat: 35.68 + Math.floor(i / 7) * 2e-4,
  height: 40 + i,
  species: i % 3 === 0 ? "pine" : "default",
  size: 6 + (i % 5),
  properties: { id: i, name: `tree ${i}` },
}));

const result = buildTreeTiles(
  trees,
  { default: triangleModel(), pine: triangleModel() },
  { maxTreesPerTile: 4 },
);
function file(path: string): Uint8Array {
  const bytes = result.files.get(path);
  if (!bytes) throw new Error(`no file ${path}`);
  return bytes;
}
const json = (path: string): GltfJson => JSON.parse(decoder.decode(file(path)));

/** Each content GLB with the world transform of its tile. */
function contents(directory: string): { glb: string; world: Mat4 }[] {
  const out: { glb: string; world: Mat4 }[] = [];
  const walk = (tile: GltfJson, parent: Mat4) => {
    const world = multiply(parent, tile.transform);
    if (tile.content)
      out.push({ glb: `${directory}/${tile.content.uri}`, world });
    for (const child of tile.children ?? []) walk(child, world);
  };
  walk(
    json(`${directory}/tileset.json`).root,
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  );
  return out;
}

describe("buildTreeTiles", () => {
  it("writes one external tileset per species under the root", () => {
    const root = json("tileset.json");
    expect(root.root.refine).toBe("ADD");
    expect(root.root.children.map((c: GltfJson) => c.content.uri)).toEqual([
      "pine/tileset.json",
      "default/tileset.json",
    ]);
    expect(result.species.map((s) => s.trees)).toEqual([14, 26]);
    expect(result.species.every((s) => s.levels > 1)).toBe(true);
  });

  it("places every tree's foot at its position, with its properties", () => {
    const seen = new Set<number>();
    for (const species of result.species) {
      for (const { glb, world } of contents(species.directory)) {
        const { json: gltf, bin } = parseGlb(file(glb));
        const instancing = gltf.nodes[0].extensions.EXT_mesh_gpu_instancing;
        const read = (accessor: number, size: number) => {
          const view = gltf.bufferViews[gltf.accessors[accessor].bufferView];
          return new Float32Array(
            bin.slice(view.byteOffset, view.byteOffset + view.byteLength)
              .buffer,
          ).slice(0, gltf.accessors[accessor].count * size);
        };
        const translation = read(instancing.attributes.TRANSLATION, 3);
        const scale = read(instancing.attributes.SCALE, 3);
        const table = gltf.extensions.EXT_structural_metadata.propertyTables[0];
        const idView = gltf.bufferViews[table.properties.id.values];
        const ids = new Float64Array(
          bin.slice(idView.byteOffset, idView.byteOffset + idView.byteLength)
            .buffer,
        );
        expect(gltf.nodes[0].extensions.EXT_instance_features).toEqual({
          featureIds: [{ featureCount: ids.length, propertyTable: 0 }],
        });
        ids.forEach((id, k) => {
          const tree = trees[id];
          seen.add(id);
          // The model's part sits 1 above its origin, scaled by 2: the
          // origin is the translation minus the scaled offset, straight up.
          const s = scale[k * 3] / 2;
          expect(s).toBeCloseTo((tree.size ?? 3) / 3, 5);
          const [x, y, z] = [
            translation[k * 3],
            translation[k * 3 + 1] - s,
            translation[k * 3 + 2],
          ];
          const foot = transformPoint(world, [x, -z, y]); // Y up to Z up
          const expected = ecef(tree.lng, tree.lat, tree.height);
          foot.forEach((v, axis) => expect(v).toBeCloseTo(expected[axis], 3));
        });
      }
    }
    expect(seen.size).toBe(trees.length);
  });

  it("refuses a species without a model", () => {
    expect(() =>
      buildTreeTiles([{ ...trees[0], species: "oak" }], {
        default: triangleModel(),
      }),
    ).toThrow("no model for species: oak");
  });
});
