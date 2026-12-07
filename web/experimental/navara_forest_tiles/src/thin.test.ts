import { describe, expect, it } from "vitest";

import { pieces, thinComponents } from "./thin";

/** `count` separate unit squares (two triangles each) in a row. */
function leaves(count: number) {
  const positions = new Float32Array(count * 4 * 3);
  const indices = new Uint32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const x = i * 3;
    positions.set([x, 0, 0, x + 1, 0, 0, x + 1, 1, 0, x, 1, 0], i * 12);
    const v = i * 4;
    indices.set([v, v + 1, v + 2, v, v + 2, v + 3], i * 6);
  }
  return { positions, indices };
}

const area = (positions: Float32Array, indices: Uint32Array) => {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]].map((v) => [
      positions[v * 3],
      positions[v * 3 + 1],
    ]);
    sum +=
      Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) /
      2;
  }
  return sum;
};

describe("pieces", () => {
  it("joins triangles that share a vertex or a position", () => {
    const { positions, indices } = leaves(3);
    expect(pieces(indices, positions).count).toBe(3);
    // The same square, its second triangle on separate vertices.
    const split = new Float32Array([
      0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0,
    ]);
    expect(pieces(new Uint32Array([0, 1, 2, 3, 4, 5]), split).count).toBe(1);
  });
});

describe("thinComponents", () => {
  it("keeps whole leaves, about the share asked for", () => {
    const { positions, indices } = leaves(400);
    const kept = thinComponents(indices, positions, 200);
    expect(kept.length % 6).toBe(0);
    expect(kept.length / 3).toBeGreaterThan(140);
    expect(kept.length / 3).toBeLessThan(260);
  });

  it("grows the kept leaves to about the cover of all of them", () => {
    const { positions, indices } = leaves(400);
    const before = area(positions, indices);
    const kept = thinComponents(indices, positions, 200);
    // Half the leaves, each √2 larger: about the same area.
    expect(area(positions, kept) / before).toBeGreaterThan(0.75);
    expect(area(positions, kept) / before).toBeLessThan(1.3);
  });

  it("grows a leaf at most 4 times", () => {
    const { positions, indices } = leaves(1000);
    const kept = thinComponents(indices, positions, 20);
    const perLeaf = area(positions, kept) / (kept.length / 6);
    expect(perLeaf).toBeCloseTo(16, 5);
  });

  it("returns the leaves as they are when the target is not below them", () => {
    const { positions, indices } = leaves(10);
    expect(thinComponents(indices, positions, 20)).toBe(indices);
  });
});
