import { Vector3 } from "three";
import { describe, expect, it } from "vitest";

import { hemiOctDecode, hemiOctEncode, viewFrame } from "./treeImpostor";

const FRAMES = 8;
const gridPoint = (i: number, j: number) =>
  hemiOctDecode(i / (FRAMES - 1), j / (FRAMES - 1));

describe("hemi-octahedral views", () => {
  it("round-trips every direction of the upper hemisphere", () => {
    for (let u = 0; u <= 1; u += 0.125) {
      for (let v = 0; v <= 1; v += 0.125) {
        const d = hemiOctDecode(u, v);
        expect(d.y).toBeGreaterThanOrEqual(0);
        const [eu, ev] = hemiOctEncode(d);
        expect(eu).toBeCloseTo(u, 6);
        expect(ev).toBeCloseTo(v, 6);
      }
    }
  });

  it("puts the outer ring of grid points on the horizon", () => {
    for (let k = 0; k < FRAMES; k++) {
      for (const [i, j] of [
        [k, 0],
        [k, FRAMES - 1],
        [0, k],
        [FRAMES - 1, k],
      ]) {
        expect(gridPoint(i, j).y).toBeCloseTo(0, 6);
      }
    }
    // Inner points look down from above the horizon.
    expect(gridPoint(3, 3).y).toBeGreaterThan(0.8);
  });

  it("picks the grid point nearest a direction", () => {
    // A camera a little below the horizon lands on the horizon ring.
    const d = new Vector3(0.3, 0.001, 0.9).normalize();
    const [u, v] = hemiOctEncode(d);
    const [i, j] = [u, v].map((x) => Math.round(x * (FRAMES - 1)));
    const ring = Math.min(i, j, FRAMES - 1 - i, FRAMES - 1 - j);
    expect(ring).toBe(0);
    expect(gridPoint(i, j).angleTo(d)).toBeLessThan(Math.PI / 8);
  });

  it("frames a view upright: right-handed, up toward +Y", () => {
    for (const d of [gridPoint(0, 3), gridPoint(2, 5), gridPoint(3, 4)]) {
      const { right, up } = viewFrame(d);
      expect(right.length()).toBeCloseTo(1, 6);
      expect(up.length()).toBeCloseTo(1, 6);
      expect(right.dot(d)).toBeCloseTo(0, 6);
      expect(up.dot(d)).toBeCloseTo(0, 6);
      expect(right.y).toBeCloseTo(0, 6);
      expect(up.y).toBeGreaterThan(0);
      // right × up = d: the quad's front faces the camera.
      expect(new Vector3().crossVectors(right, up).angleTo(d)).toBeCloseTo(
        0,
        5,
      );
    }
  });
});
