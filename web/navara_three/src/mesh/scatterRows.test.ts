import { describe, expect, it } from "vitest";

import { ScatterRows } from "./scatterRows";

/** Feet 10 m apart along x, linked first to last; a lone instance last. */
const straight = () => {
  const positions = Float32Array.from([
    0, 0, 0, 10, 0, 0, 20, 0, 0, 30, 0, 0, 99, 0, 0,
  ]);
  const steps = Float32Array.from([1, 1, 1, 0, 0]);
  return { positions, steps };
};

/** The rows of a test's links, which must have some. */
const rowsOf = (steps: Float32Array, positions: Float32Array) => {
  const rows = ScatterRows.from(steps, positions);
  if (!rows) throw new Error("no rows");
  return rows;
};

type Placed = Record<number, number[] | undefined>;

const driven = (
  rows: ScatterRows,
  travelled: number,
  anchors: Float32Array,
) => {
  const placed: Placed = {};
  rows.drive(travelled, anchors, (i, ...rest) => {
    placed[i] = rest[0] === undefined ? undefined : (rest as number[]);
  });
  return placed;
};

describe("ScatterRows", () => {
  it("reads one row from the links, leaving a lone instance out", () => {
    const { positions, steps } = straight();
    const rows = ScatterRows.from(steps, positions);
    expect(rows).toBeDefined();
    expect(Array.from(rows?.rowOf ?? [])).toEqual([0, 0, 0, 0, -1]);
    expect(
      ScatterRows.from(new Float32Array(3), new Float32Array(9)),
    ).toBeUndefined();
  });

  it("drives every instance along the row, facing the way it drives", () => {
    const { positions, steps } = straight();
    const rows = rowsOf(steps, positions);
    const placed = driven(rows, 4, positions);
    expect(placed[0]?.slice(0, 3)).toEqual([4, 0, 0]);
    expect(placed[2]?.slice(0, 3)).toEqual([24, 0, 0]);
    expect(placed[1]?.slice(3, 6)).toEqual([1, 0, 0]);
    // Between the places of instances 1 and 2, 40 % of the way.
    expect(placed[1]?.slice(6, 8)).toEqual([1, 2]);
    expect(placed[1]?.[8]).toBeCloseTo(0.4);
    // The lone instance is in no row: it is not driven.
    expect(4 in placed).toBe(false);
  });

  it("takes the last instance off the row for one gap, then back in at the start", () => {
    const { positions, steps } = straight();
    const rows = rowsOf(steps, positions);
    // 30 m of row and a 10 m gap: a 40 m loop.
    expect(driven(rows, 5, positions)[3]).toBeUndefined();
    expect(driven(rows, 12, positions)[3]?.slice(0, 3)).toEqual([2, 0, 0]);
    // Backward: the first instance leaves at the start.
    expect(driven(rows, -5, positions)[0]).toBeUndefined();
    expect(driven(rows, -5, positions)[1]?.slice(0, 3)).toEqual([5, 0, 0]);
  });

  it("follows the feet between places, terrain included", () => {
    const positions = Float32Array.from([0, 0, 0, 10, 0, 2, 20, 0, 2]);
    const rows = rowsOf(Float32Array.from([1, 1, 0]), positions);
    const half = Math.hypot(10, 2) / 2;
    const [x, , z] = driven(rows, half, positions)[0] ?? [];
    expect(x).toBeCloseTo(5);
    expect(z).toBeCloseTo(1);
  });
});
