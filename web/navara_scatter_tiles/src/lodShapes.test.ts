import { Document, NodeIO, type Node } from "@gltf-transform/core";
import { describe, expect, it } from "vitest";

import { addModelLods } from "./lods";
import { buildScatterTiles } from "./scatterTiles";

/** Triangles of a part, as corners one after the other. */
type Soup = number[];
type Part = { soup: Soup; alphaMode: "OPAQUE" | "MASK" };
type Model = {
  parts: Part[];
  trunkTop?: number;
  crown?: boolean;
  /** Share of its size that a level keeps along each axis, 0.8 by default;
   * less where a few loose pieces make the size and some of them go. */
  size?: number;
};

/** A grid of `nu` × `nv` quads, bent by `at`, which takes 0 to 1 each way. */
function grid(
  nu: number,
  nv: number,
  at: (u: number, v: number) => number[],
): Soup {
  const out: Soup = [];
  for (let i = 0; i < nu; i++)
    for (let j = 0; j < nv; j++) {
      const [a, b, c, d] = [
        at(i / nu, j / nv),
        at(i / nu, (j + 1) / nv),
        at(((i + 1) % nu) / nu, (j + 1) / nv),
        at(((i + 1) % nu) / nu, j / nv),
      ];
      out.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  return out;
}

const trunk = (sides: number, rings: number) =>
  grid(sides, rings, (u, v) => {
    const turn = 2 * Math.PI * u;
    return [Math.cos(turn) * 0.2, v * 2.2, Math.sin(turn) * 0.2];
  });

const ball = (side: number, radius: number, x: number, y: number, z: number) =>
  grid(side, side, (u, v) => {
    const [turn, fall] = [2 * Math.PI * u, Math.PI * v];
    return [
      x + Math.cos(turn) * Math.sin(fall) * radius,
      y - Math.cos(fall) * radius,
      z + Math.sin(turn) * Math.sin(fall) * radius,
    ];
  });

/** Numbers in [0, 1), the same on every run. */
function random(seed: number) {
  let state = seed;
  return () => (state = (state * 16807) % 2147483647) / 2147483647;
}

/** A square card of `size` facing z. */
const card = (x: number, y: number, z: number, size: number): Soup => {
  const [l, r, b, t] = [x - size / 2, x + size / 2, y - size / 2, y + size / 2];
  return [l, b, z, r, b, z, r, t, z, l, b, z, r, t, z, l, t, z];
};

/** `count` cards of `size` in a crown 3 m wide, from 2.5 m to 4.5 m up. */
function cards(count: number, size: number): Soup {
  const next = random(count);
  return Array.from({ length: count }, () =>
    card((next() - 0.5) * 3, 2.5 + next() * 2, (next() - 0.5) * 3, size),
  ).flat();
}

/** Crossed cards from the ground up, 1 m tall. */
const ivy: Soup = [-0.5, 0, 0.5].flatMap((z) => card(0.4, 0.5, z, 1));

const models: [string, Model][] = [];
for (const [sides, rings] of [
  [6, 3],
  [8, 4],
  [12, 20],
  [40, 40],
])
  for (const count of [800, 3000, 20_000]) {
    const [wood, leaves] = [trunk(sides, rings), cards(count, 0.25)];
    const name = `a trunk of ${wood.length / 9} triangles and ${count} cards`;
    const tree = { trunkTop: 2.2, crown: true };
    models.push(
      [
        `${name} in one alpha material`,
        { ...tree, parts: [{ soup: [...wood, ...leaves], alphaMode: "MASK" }] },
      ],
      [
        `${name} in one alpha material, cards first`,
        { ...tree, parts: [{ soup: [...leaves, ...wood], alphaMode: "MASK" }] },
      ],
      [
        `${name} of two materials`,
        {
          ...tree,
          parts: [
            { soup: wood, alphaMode: "OPAQUE" },
            { soup: leaves, alphaMode: "MASK" },
          ],
        },
      ],
    );
  }
models.push(
  [
    "a trunk and 2000 opaque needles in one material",
    {
      trunkTop: 2.2,
      crown: true,
      parts: [
        { soup: [...trunk(8, 4), ...cards(2000, 0.1)], alphaMode: "OPAQUE" },
      ],
    },
  ],
  [
    "a trunk and 400 twigs, each its own mesh of 8 cards",
    {
      trunkTop: 2.2,
      crown: true,
      parts: [
        { soup: trunk(40, 40), alphaMode: "OPAQUE" },
        ...Array.from({ length: 400 }, (_, i): Part => {
          const next = random(i + 1);
          const [x, y, z] = [next() * 3 - 1.5, 2.6 + next() * 2, next() * 3];
          return {
            soup: Array.from({ length: 8 }, () =>
              card(x + next() * 0.1, y + next() * 0.1, z + next() * 0.1, 0.2),
            ).flat(),
            alphaMode: "MASK",
          };
        }),
      ],
    },
  ],
  [
    "a trunk with ivy at its foot",
    {
      size: 0.6,
      parts: [
        { soup: trunk(60, 60), alphaMode: "OPAQUE" },
        { soup: ivy, alphaMode: "MASK" },
      ],
    },
  ],
  [
    "1000 loose stones",
    {
      size: 0.6,
      parts: [
        {
          soup: Array.from({ length: 1000 }, (_, i) => {
            const next = random(i + 1);
            return ball(8, 0.08, next() * 3, 0.1 + next() * 0.3, next() * 3);
          }).flat(),
          alphaMode: "OPAQUE",
        },
      ],
    },
  ],
);
for (const side of [60, 120, 250])
  for (const alphaMode of ["OPAQUE", "MASK"] as const)
    models.push([
      `a ball of ${2 * side * side} triangles, ${alphaMode}`,
      { parts: [{ soup: ball(side, 1, 0, 1, 0), alphaMode }] },
    ]);

async function write({ parts }: Model): Promise<Uint8Array> {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene();
  for (const { soup, alphaMode } of parts) {
    // One vertex per position, as most files have them.
    const seen = new Map<string, number>();
    const positions: number[] = [];
    const indices = new Uint32Array(soup.length / 3).map((_, i) => {
      const at = soup
        .slice(i * 3, i * 3 + 3)
        .map((n) => Math.fround(n + 0) || 0);
      const key = at.join();
      const found = seen.get(key);
      if (found !== undefined) return found;
      seen.set(key, seen.size);
      positions.push(...at);
      return seen.size - 1;
    });
    const prim = doc
      .createPrimitive()
      .setMaterial(doc.createMaterial().setAlphaMode(alphaMode))
      .setIndices(
        doc
          .createAccessor()
          .setType("SCALAR")
          .setArray(indices)
          .setBuffer(buffer),
      )
      .setAttribute(
        "POSITION",
        doc
          .createAccessor()
          .setType("VEC3")
          .setArray(Float32Array.from(positions))
          .setBuffer(buffer),
      );
    scene.addChild(
      doc.createNode().setMesh(doc.createMesh().addPrimitive(prim)),
    );
  }
  return new NodeIO().writeBinary(doc);
}

/** The triangles each level of `glb` draws, finest first. */
async function soups(glb: Uint8Array): Promise<Soup[]> {
  const io = new NodeIO();
  const { json } = await io.binaryToJSON(glb);
  const nodes = (await io.readBinary(glb)).getRoot().listNodes();
  const top = json.nodes?.findIndex((n) => n.extensions?.["MSFT_lod"]) ?? -1;
  const { ids } = json.nodes?.[top].extensions?.["MSFT_lod"] as {
    ids: number[];
  };
  return [top, ...ids].map((i) => {
    const out: Soup = [];
    nodes[i].traverse((node: Node) => {
      for (const prim of node.getMesh()?.listPrimitives() ?? []) {
        const positions = prim.getAttribute("POSITION")?.getArray() ?? [];
        for (const v of prim.getIndices()?.getArray() ?? [])
          for (let a = 0; a < 3; a++) out.push(positions[v * 3 + a]);
      }
    });
    return out;
  });
}

function measure(soup: Soup, trunkTop = 0) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let [trunk, rest] = [0, 0];
  for (let t = 0; t < soup.length; t += 9) {
    const [a, b, c] = [0, 3, 6].map((k) => soup.slice(t + k, t + k + 3));
    for (const p of [a, b, c])
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], p[i]);
        max[i] = Math.max(max[i], p[i]);
      }
    const [u, v] = [b, c].map((p) => p.map((n, i) => n - a[i]));
    const area =
      Math.hypot(
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
      ) / 2;
    if (Math.max(a[1], b[1], c[1]) <= trunkTop + 1e-3) trunk += area;
    else rest += area;
  }
  return { min, max, trunk, rest };
}

/** What `level`, of `triangles` of the `total` ones, lacks of `source`. */
function losses(
  model: Model,
  source: ReturnType<typeof measure>,
  level: ReturnType<typeof measure>,
  { triangles, total }: { triangles: number; total: number },
): string[] {
  const out: string[] = [];
  for (let i = 0; i < 3; i++) {
    const size = source.max[i] - source.min[i];
    const kept = (level.max[i] - level.min[i]) / size;
    if (
      level.min[i] < source.min[i] - 1e-3 ||
      level.max[i] > source.max[i] + 1e-3
    )
      out.push(`reaches out of the model along ${"xyz"[i]}`);
    // Written so that an empty level, of no size, is a loss too.
    if (!(kept > (model.size ?? 0.8))) out.push(`${kept} of ${"xyz"[i]}`);
  }
  const trunk = level.trunk / source.trunk;
  if (model.trunkTop && trunk < 0.5) out.push(`${trunk} of the trunk`);
  // Leaves grow at most 4 times each way: 16 times their area.
  const cover = level.rest / source.rest;
  if (model.crown && cover < 0.5 * Math.min(1, (16 * triangles) / total))
    out.push(`${cover} of the leaves' cover`);
  return out.map((loss) => `${loss}, at ${triangles} of ${total} triangles`);
}

const geojson = JSON.stringify({
  type: "FeatureCollection",
  features: [0, 1, 2].map((id) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [139.75 + id * 1e-4, 35.68] },
    properties: { id },
  })),
});

describe("every level of a model keeps its size, its trunk and its cover", () => {
  it.each(models)(
    "%s",
    async (_, model) => {
      const glb = await write(model);
      const source = measure(
        model.parts.flatMap((p) => p.soup),
        model.trunkTop,
      );
      const total = model.parts.reduce((n, p) => n + p.soup.length / 9, 0);
      for (const triangles of [undefined, [4000, 800, 200]]) {
        const made = await addModelLods(glb, triangles);
        if (made === glb) continue;
        const lost = (await soups(made)).flatMap((soup) =>
          losses(model, source, measure(soup, model.trunkTop), {
            triangles: soup.length / 9,
            total,
          }),
        );
        expect(lost).toEqual([]);
        const { models: built } = buildScatterTiles(geojson, [made], {
          url: "m.glb",
          lods: true,
        });
        expect(built[0].lods.length).toBeGreaterThan(1);
      }
    },
    // About 0.3 s alone; up to 5 s on a CI runner shared with other packages.
    60_000,
  );
});
