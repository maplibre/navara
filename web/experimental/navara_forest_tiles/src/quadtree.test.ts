import { describe, expect, it } from "vitest";

import { buildQuadtree, rootBounds, type QuadNode } from "./quadtree";

const nodes = (root: QuadNode): QuadNode[] => [
  root,
  ...root.children.flatMap(nodes),
];

describe("buildQuadtree", () => {
  // 50 × 50 trees on a 10 m grid.
  const lng: number[] = [];
  const lat: number[] = [];
  for (let i = 0; i < 50; i++) {
    for (let j = 0; j < 50; j++) {
      lng.push(139.7 + i * 1.1e-4);
      lat.push(35.6 + j * 0.9e-4);
    }
  }
  const rank = lng.map((_, i) => ((i * 7919) % 2500) / 2500);
  const root = buildQuadtree(lng, lat, rank, rootBounds(lng, lat), 300);
  const all = nodes(root);

  it("draws every tree exactly once, at most 300 per node", () => {
    const drawn = all.flatMap((n) => n.content).sort((a, b) => a - b);
    expect(drawn).toEqual(lng.map((_, i) => i));
    for (const n of all) expect(n.content.length).toBeLessThanOrEqual(300);
  });

  it("draws the lowest ranks first, so a child only adds trees", () => {
    for (const n of all) {
      const top = Math.max(...n.content.map((i) => rank[i]));
      for (const c of n.children.flatMap(nodes)) {
        for (const i of c.content) expect(rank[i]).toBeGreaterThan(top);
      }
    }
  });

  it("keeps a child's trees inside it and its error below its parent's", () => {
    for (const n of all) {
      const [w, s, e, nn] = n.bounds;
      for (const i of n.subtree) {
        expect(lng[i] >= w && lng[i] < e && lat[i] >= s && lat[i] < nn).toBe(
          true,
        );
      }
      for (const c of n.children) {
        expect(c.geometricError).toBeLessThanOrEqual(n.geometricError);
      }
    }
    const leaves = all.filter((n) => n.children.length === 0);
    expect(leaves.map((n) => n.geometricError)).toEqual(leaves.map(() => 0));
    // The root draws 300 of 2500 trees on ~0.5 × 0.5 km: ~29 m apart.
    expect(root.geometricError).toBeGreaterThan(20);
    expect(root.geometricError).toBeLessThan(40);
  });
});
