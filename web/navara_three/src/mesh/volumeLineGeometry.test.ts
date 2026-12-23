import { InstancedBufferAttribute } from "three";
import { describe, expect, it } from "vitest";

import { createVolumeLineGeometry } from "./volumeLineGeometry";

/** A line of two segments along x, 1 km up the z axis from 65536 m. */
const line = () => ({
  position: new Float32Array(24),
  startHigh: new Float32Array([0, 0, 65536, 0, 0, 65536]),
  startLow: new Float32Array([0, 0, 1000, 10, 0, 1000]),
  endHigh: new Float32Array([0, 0, 65536, 0, 0, 65536]),
  endLow: new Float32Array([10, 0, 1000, 40, 0, 1000]),
  startNormalAndLengthHigh: new Float32Array(8),
  endNormalAndSegmentLength: new Float32Array(8),
  rightNormalAndLineLength: new Float32Array(8),
  indices: new Uint32Array(36),
});

describe("createVolumeLineGeometry", () => {
  it("draws one box once per segment", () => {
    const geometry = createVolumeLineGeometry(line());

    expect(geometry.instanceCount).toBe(2);
    expect(geometry.index?.count).toBe(36);
    for (const [name, attribute] of Object.entries(geometry.attributes)) {
      const perSegment = attribute instanceof InstancedBufferAttribute;
      expect([name, perSegment]).toEqual([name, name !== "position"]);
      expect([name, attribute.count]).toEqual([name, perSegment ? 2 : 8]);
    }
  });

  it("bounds the line, not the box", () => {
    const { boundingSphere } = createVolumeLineGeometry(line());

    expect(boundingSphere?.center.toArray()).toEqual([20, 0, 66536]);
    expect(boundingSphere?.radius).toBe(20);
  });
});
