import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Document, NodeIO, type Node } from "@gltf-transform/core";
import { describe, expect, it } from "vitest";

import { dracoCompressed } from "./__fixtures__/dracoCompressed";
import { triangleModel } from "./__fixtures__/triangleModel";
import { withConfigLods } from "./configLods";
import { addModelLods, buildLods } from "./lods";
import { buildScatterTiles } from "./scatterTiles";

/** Two bumpy walls of 2 × `side`² triangles each, standing 10 m apart, red on
 * the left (node `left`) and green on the right (`right`), in vertex colors. */
async function walls(side = 40): Promise<Uint8Array> {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene();
  for (const [name, x, color] of [
    ["left", -5, [1, 0, 0]],
    ["right", 5, [0, 1, 0]],
  ] as const) {
    const positions: number[] = [];
    const indices: number[] = [];
    for (let i = 0; i <= side; i++)
      for (let j = 0; j <= side; j++)
        positions.push(i / side, (2 * j) / side, Math.sin(i * j) * 0.05);
    for (let i = 0; i < side; i++)
      for (let j = 0; j < side; j++) {
        const [a, b] = [i * (side + 1) + j, (i + 1) * (side + 1) + j];
        indices.push(a, b, a + 1, b, b + 1, a + 1);
      }
    const count = positions.length / 3;
    const colors = Float32Array.from(
      { length: count * 3 },
      (_, k) => color[k % 3],
    );
    const accessor = (type: "VEC3" | "SCALAR") =>
      doc.createAccessor().setType(type).setBuffer(buffer);
    const prim = doc
      .createPrimitive()
      .setIndices(accessor("SCALAR").setArray(Uint32Array.from(indices)))
      .setAttribute(
        "POSITION",
        accessor("VEC3").setArray(Float32Array.from(positions)),
      )
      .setAttribute("COLOR_0", accessor("VEC3").setArray(colors));
    scene.addChild(
      doc
        .createNode(name)
        .setTranslation([x, 0, 0])
        .setMesh(doc.createMesh().addPrimitive(prim)),
    );
  }
  return new NodeIO().writeBinary(doc);
}

const primitives = (node: Node) => node.getMesh()?.listPrimitives() ?? [];
const trianglesOf = (node: Node) =>
  primitives(node).reduce(
    (n, p) => n + (p.getIndices()?.getCount() ?? 0) / 3,
    0,
  );

describe("addModelLods", () => {
  it("keeps the whole scene, where it stands, with its vertex colors", async () => {
    const glb = await addModelLods(await walls(), [2000, 400]);
    const doc = await new NodeIO().readBinary(glb);
    const levels = doc.getRoot().listNodes();
    expect(levels).toHaveLength(2);
    expect(trianglesOf(levels[0])).toBeLessThan(2400);
    expect(trianglesOf(levels[1])).toBeLessThan(600);
    for (const level of levels) {
      const [left, right] = primitives(level);
      for (const [prim, x, color] of [
        [left, -5, [1, 0, 0]],
        [right, 5, [0, 1, 0]],
      ] as const) {
        const position = prim.getAttribute("POSITION");
        expect(position?.getMinNormalized([])[0]).toBeCloseTo(x, 5);
        expect(position?.getMaxNormalized([])[0]).toBeCloseTo(x + 1, 5);
        expect(prim.getAttribute("COLOR_0")?.getElement(0, [])).toEqual(color);
      }
    }
  });

  it("returns a model that needs no levels, or holds some, as it is", async () => {
    const light = triangleModel();
    expect(await addModelLods(light)).toBe(light);
    const made = await addModelLods(await walls(), [2000, 400]);
    expect(await addModelLods(made, [100])).toBe(made);
  });

  it("makes no second level as heavy as the model", async () => {
    // The walls are 6,400 triangles.
    const glb = await addModelLods(await walls(), [90_000, 30_000, 400]);
    const doc = await new NodeIO().readBinary(glb);
    expect(doc.getRoot().listScenes()[0].listChildren()).toHaveLength(1);
    const [finest, ...coarser] = await levelsOf(glb);
    expect(coarser).toHaveLength(1);
    const walled = finest.listChildren().map(trianglesOf);
    expect(walled).toEqual([3200, 3200]);
  });
});

const usesDraco = async (glb: Uint8Array) =>
  (await new NodeIO().binaryToJSON(glb)).json.extensionsUsed?.includes(
    "KHR_draco_mesh_compression",
  ) ?? false;

describe("a Draco-compressed model", () => {
  it("gets levels, written uncompressed", async () => {
    const model = await dracoCompressed(await walls());
    expect(await usesDraco(model)).toBe(true);
    const glb = await addModelLods(model, [2000, 400]);
    expect(await usesDraco(glb)).toBe(false);
    const levels = await levelsOf(glb);
    expect(levels).toHaveLength(2);
    expect(trianglesOf(levels[0])).toBeLessThan(2400);
    expect(trianglesOf(levels[1])).toBeLessThan(600);
  });

  it("keeps itself, decoded, as its finest level", async () => {
    // The walls are 6,400 triangles, fewer than the first level's.
    const model = await dracoCompressed(await walls());
    const glb = await addModelLods(model, [10_000, 400]);
    expect(await usesDraco(glb)).toBe(false);
    const [finest, ...coarser] = await levelsOf(glb);
    expect(finest.listChildren().map(trianglesOf)).toEqual([3200, 3200]);
    expect(coarser).toHaveLength(1);
  });

  it("that needs no levels is returned as it is", async () => {
    const model = await dracoCompressed(await walls());
    expect(await addModelLods(model, [100_000])).toBe(model);
  });

  it("gets levels from the lods command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "navara-lods-"));
    try {
      const [input, output] = [join(dir, "in.glb"), join(dir, "out.glb")];
      await writeFile(input, await dracoCompressed(await walls()));
      const report = await buildLods(input, output, {
        node: "left",
        triangles: [2000, 400],
      });
      expect(report).toHaveLength(2);
      expect(await usesDraco(await readFile(output))).toBe(false);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

/** A grid of `side`² quads bent into a tube 2 m tall, as one connected piece:
 * open at both ends, or drawn together there when `closed`. */
function tube(side: number, closed: boolean) {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= side; i++)
    for (let j = 0; j <= side; j++) {
      const turn = (2 * Math.PI * i) / side;
      const radius = closed ? 0.3 * Math.sin((Math.PI * j) / side) : 0.3;
      positions.push(
        Math.cos(turn) * radius,
        (2 * j) / side,
        Math.sin(turn) * radius,
      );
    }
  for (let i = 0; i < side; i++)
    for (let j = 0; j < side; j++) {
      const [a, b] = [i * (side + 1) + j, (i + 1) * (side + 1) + j];
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  return { positions, indices };
}

/** One tube with a material of `alphaMode`, under a node edited by `edit`,
 * with the triangles of `more` in the same primitive. */
async function tubeModel(
  side: number,
  alphaMode: "OPAQUE" | "MASK" | "BLEND",
  edit?: (node: Node, doc: Document) => void,
  closed = false,
  more?: { positions: number[]; indices: number[] },
): Promise<Uint8Array> {
  const { positions, indices } = tube(side, closed);
  if (more) {
    const first = positions.length / 3;
    positions.push(...more.positions);
    for (const i of more.indices) indices.push(first + i);
  }
  const doc = new Document();
  const buffer = doc.createBuffer();
  const accessor = (type: "VEC3" | "SCALAR") =>
    doc.createAccessor().setType(type).setBuffer(buffer);
  const prim = doc
    .createPrimitive()
    .setMaterial(doc.createMaterial().setAlphaMode(alphaMode))
    .setIndices(accessor("SCALAR").setArray(Uint32Array.from(indices)))
    .setAttribute(
      "POSITION",
      accessor("VEC3").setArray(Float32Array.from(positions)),
    )
    .setAttribute(
      "NORMAL",
      // Those of a cone rather than the tube: slanted to the axis.
      accessor("VEC3").setArray(
        Float32Array.from(positions, (v, k) =>
          k % 3 === 1 ? Math.SQRT1_2 : (v / 0.3) * Math.SQRT1_2,
        ),
      ),
    );
  const node = doc.createNode().setMesh(doc.createMesh().addPrimitive(prim));
  doc.createScene().addChild(node);
  edit?.(node, doc);
  return new NodeIO().writeBinary(doc);
}

/** The node that draws each level of `glb`, finest first: a finest level kept
 * from the file is under a node of its own. */
async function levelsOf(glb: Uint8Array): Promise<Node[]> {
  const io = new NodeIO();
  const { json } = await io.binaryToJSON(glb);
  const nodes = (await io.readBinary(glb)).getRoot().listNodes();
  const top = json.nodes?.findIndex((n) => n.extensions?.["MSFT_lod"]) ?? -1;
  const { ids } = json.nodes?.[top].extensions?.["MSFT_lod"] as {
    ids: number[];
  };
  return [top, ...ids].map((i) => {
    const children = nodes[i].listChildren();
    return children.length === 1 ? children[0] : nodes[i];
  });
}

/** Lowest and highest corner of a level's geometry. */
function extent(level: Node) {
  const all = primitives(level).map((p) => p.getAttribute("POSITION"));
  return {
    min: all.map((a) => a?.getMin([]) ?? []),
    max: all.map((a) => a?.getMax([]) ?? []),
  };
}

describe("the levels addModelLods makes", () => {
  it("keep the finest as it is in the file, materials included", async () => {
    const model = await tubeModel(60, "BLEND", (node, doc) => {
      node.setScale([1, 3, 1]);
      const strip = doc
        .createPrimitive()
        .setMode(5)
        .setAttribute(
          "POSITION",
          doc
            .createAccessor()
            .setType("VEC3")
            .setBuffer(doc.getRoot().listBuffers()[0])
            .setArray(
              Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 2, 0]),
            ),
        );
      node.getMesh()?.addPrimitive(strip);
    });
    const [original, coarse] = await levelsOf(
      await addModelLods(model, [90_000, 500]),
    );
    expect(original.getScale()).toEqual([1, 3, 1]);
    expect(primitives(original).map((p) => p.getMode())).toEqual([4, 5]);
    expect(trianglesOf(original)).toBe(7200);
    // The strip is kept in the coarser level too, as triangles.
    expect(primitives(coarse).map((p) => p.getMode())).toEqual([4, 4]);
    for (const level of [original, coarse])
      expect(primitives(level)[0].getMaterial()?.getAlphaMode()).toBe("BLEND");
  });

  it("keep the shape of a part, however few triangles it is given", async () => {
    // A closed surface does not get as light as asked: it stays heavier
    // rather than being crushed flat or pruned whole.
    const levels = await levelsOf(
      await addModelLods(
        await tubeModel(60, "OPAQUE", undefined, true),
        [90_000, 1_000, 100],
      ),
    );
    expect(levels).toHaveLength(3);
    for (const level of levels) {
      const { min, max } = extent(level);
      for (const [axis, size] of [0.6, 2, 0.6].entries())
        expect(max[0][axis] - min[0][axis]).toBeGreaterThan(size * 0.8);
    }
  });

  it("thin the leaves of a primitive, not the trunk among them", async () => {
    // Both in one alpha material: a trunk of 7,200 triangles, 2 m tall, and
    // 2,000 leaves around its upper half.
    const cards = { positions: [] as number[], indices: [] as number[] };
    for (let i = 0; i < 2000; i++) {
      const [x, y, z] = [Math.cos(i), 1 + (i % 100) / 101, Math.sin(i)];
      const v = i * 3;
      cards.positions.push(x, y, z, x + 0.01, y, z, x, y + 0.01, z);
      cards.indices.push(v, v + 1, v + 2);
    }
    const levels = await levelsOf(
      await addModelLods(
        await tubeModel(60, "MASK", undefined, false, cards),
        [90_000, 1_000],
      ),
    );
    const [trunk, leaves] = primitives(levels[1]).map((p) => {
      const position = p.getAttribute("POSITION");
      return {
        min: position?.getMin([]) ?? [],
        max: position?.getMax([]) ?? [],
        triangles: (p.getIndices()?.getCount() ?? 0) / 3,
      };
    });
    expect(trunk.min[1]).toBeCloseTo(0, 2);
    expect(trunk.max[1]).toBeCloseTo(2, 2);
    expect(trunk.max[0]).toBeLessThan(0.31);
    expect(trunk.triangles).toBeLessThan(1000);
    expect(leaves.min[1]).toBeGreaterThan(0.99);
    expect(leaves.triangles).toBeLessThan(400);
  });

  it.each([
    ["x", [0.5, 0, 0], [1, 3, 1], 3 * (2 * 0.5 + 0.3 * 0.75 ** 0.5)],
    ["y", [0, 0.5, 0], [3, 1, 1], 2],
    ["z", [0, 0, 0.5], [1, 3, 1], 3 * (2 * 0.5 + 0.3 * 0.75 ** 0.5)],
  ] as const)(
    "make the finest too for a model sheared around %s, as large as the others",
    async (_, [x, y, z], scale, height) => {
      // Turned by 60° under an uneven scale.
      const levels = await levelsOf(
        await addModelLods(
          await tubeModel(60, "OPAQUE", (node, doc) => {
            node.setRotation([x, y, z, 0.75 ** 0.5]);
            doc
              .getRoot()
              .listScenes()[0]
              .addChild(
                doc
                  .createNode()
                  .setScale([...scale])
                  .addChild(node),
              );
          }),
          [90_000, 2_000],
        ),
      );
      expect(levels.map(trianglesOf)).toEqual([7200, 2000]);
      const [finest, coarse] = levels.map((level) => {
        expect(level.getScale()).toEqual([1, 1, 1]);
        return extent(level).max[0];
      });
      for (let axis = 0; axis < 3; axis++)
        expect(coarse[axis] / finest[axis]).toBeCloseTo(1, 1);
      expect(finest[1]).toBeCloseTo(height, 2);
    },
  );

  it("keep the side each triangle of a strip or fan faces", async () => {
    // One square, facing +z, of each kind, beside a tube heavy enough to have
    // a coarser level.
    const model = await tubeModel(60, "OPAQUE", (node, doc) => {
      for (const [mode, corners] of [
        [5, [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]],
        [6, [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]],
      ] as const)
        node.getMesh()?.addPrimitive(
          doc
            .createPrimitive()
            .setMode(mode)
            .setAttribute(
              "POSITION",
              doc
                .createAccessor()
                .setType("VEC3")
                .setBuffer(doc.getRoot().listBuffers()[0])
                .setArray(Float32Array.from(corners)),
            ),
        );
    });
    const [, coarse] = await levelsOf(
      await addModelLods(model, [90_000, 7_100]),
    );
    const [, ...squares] = primitives(coarse);
    expect(squares).toHaveLength(2);
    for (const square of squares) {
      const at = (i: number) =>
        square
          .getAttribute("POSITION")
          ?.getElement(square.getIndices()?.getScalar(i) ?? 0, []) ?? [];
      const count = square.getIndices()?.getCount() ?? 0;
      expect(count).toBe(6);
      for (let t = 0; t < count; t += 3) {
        const [a, b, c] = [at(t), at(t + 1), at(t + 2)];
        const z = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        expect(z).toBeCloseTo(1, 5);
      }
    }
  });

  it("do not enlarge an alpha material's surface that is not leaves", async () => {
    const levels = await levelsOf(
      await addModelLods(await tubeModel(120, "MASK"), [90_000, 1_000, 300]),
    );
    expect(levels).toHaveLength(3);
    for (const level of levels) {
      const { min, max } = extent(level);
      expect(min[0][1]).toBeGreaterThan(-0.01);
      expect(max[0][1]).toBeLessThan(2.01);
      expect(max[0][1]).toBeGreaterThan(1.5);
    }
  });

  it("turn normals with a node that is scaled unevenly", async () => {
    const [, coarse] = await levelsOf(
      await addModelLods(
        await tubeModel(60, "OPAQUE", (node) => node.setScale([1, 5, 1])),
        [90_000, 2_000],
      ),
    );
    const normal = primitives(coarse)[0].getAttribute("NORMAL");
    const [x, y, z] = normal?.getElement(0, [0, 0, 0]) ?? [0, 0, 0];
    // Equal parts across and up, up divided by 5.
    expect(Math.hypot(x, z) / y).toBeCloseTo(5, 4);
  });

  it("keep normals outward under a mirrored node", async () => {
    const [, coarse] = await levelsOf(
      await addModelLods(
        await tubeModel(60, "OPAQUE", (node) => node.setScale([-1, 1, 1])),
        [90_000, 2_000],
      ),
    );
    const [position, normal] = ["POSITION", "NORMAL"].map(
      (name) =>
        primitives(coarse)[0].getAttribute(name)?.getElement(0, [0, 0, 0]) ??
        [],
    );
    expect(position[0] * normal[0] + position[2] * normal[2]).toBeGreaterThan(
      0,
    );
  });
});

describe("lods of a configuration", () => {
  const geojson = JSON.stringify({
    type: "FeatureCollection",
    features: Array.from({ length: 30 }, (_, id) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [139.75 + id * 1e-4, 35.68] },
      properties: { id },
    })),
  });

  it("builds tiles of the levels it makes, for the models that ask", async () => {
    const model = await walls();
    const built = await withConfigLods(
      {
        models: [
          { url: "a.glb" },
          { url: "b.glb", lods: false },
          { url: "c.glb", lods: { triangles: [3000, 500] } },
        ],
        lods: { triangles: [2000, 400, 100] },
      },
      [model, model, model],
    );
    const result = buildScatterTiles(geojson, built.models, built.options);
    expect(result.models.map((m) => [m.url, m.lods.length])).toEqual([
      ["a.glb", 3],
      ["b.glb", 0],
      ["c.glb", 2],
    ]);
    const shared = [...result.files.keys()].filter((p) => p.endsWith(".bin"));
    expect(shared.sort()).toEqual([
      "a/lod0.bin",
      "a/lod1.bin",
      "a/lod2.bin",
      "c/lod0.bin",
      "c/lod1.bin",
    ]);
  });

  it("leaves the models alone by default", async () => {
    const model = await walls();
    const built = await withConfigLods({ url: "a.glb" }, [model]);
    expect(built.models[0]).toBe(model);
    const result = buildScatterTiles(geojson, built.models, built.options);
    expect(result.models[0].lods).toEqual([]);
  });

  it("refuses lods it does not know", async () => {
    for (const lods of [{ triangles: [100, 200] }, { triangles: [] }])
      await expect(withConfigLods({ url: "a.glb", lods }, [])).rejects.toThrow(
        /positive numbers, finest first/,
      );
    for (const lods of [null, "yes", { levels: [1] }])
      await expect(
        withConfigLods({ url: "a.glb", lods } as never, []),
      ).rejects.toThrow(/"lods" must be true, false or/);
  });
});
