import {
  BufferGeometry,
  Color as ThreeColor,
  Float32BufferAttribute,
  Matrix4,
  MeshStandardMaterial,
} from "three";
import { describe, expect, it } from "vitest";

import { canopyColorOf, type ModelPart } from "./treeCanopyColor";

/** Two triangles over the square `corners` (counterclockwise seen from the side it faces). */
function quad(
  corners: number[][],
  color: number,
  matrix = new Matrix4(),
): ModelPart {
  const [p, q, r, s] = corners;
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute([...p, ...q, ...r, ...p, ...r, ...s], 3),
  );
  return {
    geometry,
    material: new MeshStandardMaterial({ color }),
    matrix,
  };
}

describe("canopyColorOf", () => {
  it("averages what faces up, weighted by the area it shows from above", () => {
    // Seen from +Y: counterclockwise in x-z means a -Z, +X turn order.
    const up = (y: number, size: number) => [
      [0, y, 0],
      [0, y, size],
      [size, y, size],
      [size, y, 0],
    ];
    const green = quad(up(10, 2), 0x00ff00); // shows 4 m²
    const blue = quad(up(12, 1), 0x0000ff); // shows 1 m²
    // A trunk side (vertical) and a crown underside (facing down) count for nothing.
    const side = quad(
      [
        [0, 0, 0],
        [1, 0, 0],
        [1, 5, 0],
        [0, 5, 0],
      ],
      0xff0000,
    );
    const under = quad([...up(8, 3)].reverse(), 0xff0000);
    const color = canopyColorOf({ parts: [green, blue, side, under] });
    const expected = new ThreeColor(0, 0.8, 0.2); // linear
    const actual = new ThreeColor().setHex(color?.toHex() ?? 0);
    expect(actual.r).toBeCloseTo(expected.r, 2);
    expect(actual.g).toBeCloseTo(expected.g, 2);
    expect(actual.b).toBeCloseTo(expected.b, 2);
  });

  it("darkens tilted surfaces as a light from above shades them", () => {
    // A roof tilted 60° shows half its area from above, lit at cos 60° = 0.5.
    const roof = quad(
      [
        [0, 0, 0],
        [0, Math.sqrt(3), 1],
        [1, Math.sqrt(3), 1],
        [1, 0, 0],
      ],
      0xffffff,
    );
    const color = canopyColorOf({ parts: [roof] });
    const actual = new ThreeColor().setHex(color?.toHex() ?? 0);
    expect(actual.g).toBeCloseTo(0.5, 2);
  });

  it("follows each part's placement", () => {
    // Turned upside down, the square faces down and shows nothing.
    const flipped = quad(
      [
        [0, 0, 0],
        [0, 0, 1],
        [1, 0, 1],
        [1, 0, 0],
      ],
      0x00ff00,
      new Matrix4().makeRotationX(Math.PI),
    );
    expect(canopyColorOf({ parts: [flipped] })).toBeUndefined();
  });
});
