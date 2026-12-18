import { describe, expect, it } from "vitest";

import { pieces, splitLeaves, thinComponents } from "./thin";

/** `count` separate unit squares (two triangles each), 20 in a row. */
function leaves(count: number) {
  const positions = new Float32Array(count * 4 * 3);
  const indices = new Uint32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const [x, y] = [(i % 20) * 3, Math.floor(i / 20) * 3];
    positions.set([x, y, 0, x + 1, y, 0, x + 1, y + 1, 0, x, y + 1, 0], i * 12);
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

describe("splitLeaves", () => {
  /** Triangles of the leaves and of the surfaces among `count` separate fans
   * of `size` triangles and one of `trunk`. */
  const split = (
    count: number,
    size: number,
    trunk: number,
    seeThrough: boolean,
  ) => {
    const positions: number[] = [];
    const indices: number[] = [];
    const fan = (x: number, triangles: number) => {
      const first = positions.length / 3;
      positions.push(x, 0, 0);
      for (let i = 0; i <= triangles; i++) {
        positions.push(x + 0.5, i / triangles, 0);
        if (i > 0) indices.push(first, first + i, first + i + 1);
      }
    };
    for (let i = 0; i < count; i++) fan(i + 1, size);
    if (trunk > 0) fan(0, trunk);
    const { leaves, surfaces } = splitLeaves(
      Uint32Array.from(indices),
      Float32Array.from(positions),
      seeThrough,
    );
    return [leaves.length / 3, surfaces.length / 3];
  };

  it("takes pieces of at most 64 triangles of an alpha material", () => {
    expect(split(3, 64, 0, true)).toEqual([192, 0]);
    expect(split(3, 65, 0, true)).toEqual([0, 195]);
    expect(split(3, 2, 5000, true)).toEqual([6, 5000]);
  });

  it("leaves a trunk as light as the leaves among the surfaces", () => {
    const { positions, indices } = leaves(300);
    // One of them 5 times as long.
    positions[7] = positions[10] = 5;
    for (const seeThrough of [true, false]) {
      const { leaves: thin, surfaces } = splitLeaves(
        indices,
        positions,
        seeThrough,
      );
      expect([thin.length, surfaces.length]).toEqual([299 * 6, 6]);
    }
  });

  it("takes heavier pieces of an alpha material when they are many", () => {
    expect(split(200, 100, 0, true)).toEqual([20_000, 0]);
    expect(split(199, 100, 0, true)).toEqual([0, 19_900]);
  });

  it("takes the small pieces of an opaque material only when they are many", () => {
    expect(split(200, 2, 5000, false)).toEqual([400, 5000]);
    expect(split(199, 2, 5000, false)).toEqual([0, 5398]);
    expect(split(200, 100, 0, false)).toEqual([0, 20_000]);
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

  it("keeps one leaf at least", () => {
    for (const count of [1, 2, 3, 5]) {
      const { positions, indices } = leaves(count);
      expect(thinComponents(indices, positions, 0.001)).toHaveLength(6);
    }
  });

  it("grows the kept leaves to about the cover of all of them", () => {
    const { positions, indices } = leaves(400);
    const before = area(positions, indices);
    const kept = thinComponents(indices, positions, 200);
    // Half the leaves, each √2 larger: about the same area.
    expect(area(positions, kept) / before).toBeGreaterThan(0.75);
    expect(area(positions, kept) / before).toBeLessThan(1.3);
  });

  it("grows the one leaf it keeps to the cover of all, not of the target", () => {
    const { positions, indices } = leaves(5);
    const room = { min: [-100, -100, -100], max: [100, 100, 100] };
    const kept = thinComponents(indices, positions, 0.001, room);
    expect(kept).toHaveLength(6);
    expect(area(positions, kept)).toBeCloseTo(5, 4);
  });

  it("grows a leaf at most 4 times", () => {
    const { positions, indices } = leaves(1000);
    const kept = thinComponents(indices, positions, 20);
    const perLeaf = area(positions, kept) / (kept.length / 6);
    expect(perLeaf).toBeCloseTo(16, 5);
  });

  it("keeps the leaves in the box around all of them", () => {
    for (const [count, width, height] of [
      // A row as tall as each leaf: they grow along it only.
      [10, 28, 1],
      [400, 58, 58],
    ]) {
      const { positions, indices } = leaves(count);
      const before = positions.slice();
      const kept = thinComponents(indices, positions, count / 5);
      expect(positions).not.toEqual(before);
      for (const v of kept) {
        const [x, y] = [positions[v * 3], positions[v * 3 + 1]];
        expect(Math.abs(x - width / 2)).toBeLessThan(width / 2 + 1e-3);
        expect(Math.abs(y - height / 2)).toBeLessThan(height / 2 + 1e-3);
      }
    }
  });

  it("returns the leaves as they are when the target is not below them", () => {
    const { positions, indices } = leaves(10);
    expect(thinComponents(indices, positions, 20)).toBe(indices);
  });
});
