import type { MotionBinding } from "@navaramap/three";
import { describe, expect, it, vi } from "vitest";

import { phaseCount, phaseGroupOf, phaseGroups } from "./motionPhases";

// Faults planted by hand (2026-12-17), each caught:
// - the fraction taken without its integer part removed (`value * count`):
//   the 1, 1.5 and -0.25 cases fail;
// - every group played from the clip's start, its phase ignored, and the
//   copies' skeletons left un-updated: caught by
//   InstancedGltfModelMeshDesc.test.ts ("splits the objects into
//   motionPhases groups", "moves a skinned model");
// - a group kept from an earlier bind not started over when nothing plays
//   the clip, unnamed nodes left with their copies' uuids, batch ids given
//   group by group, and a stopped pose replaced on a bind: each caught by
//   its InstancedGltfModelMeshDesc.test.ts case, the others passing.

// Importing the real @navaramap/three touches WASM at module load; these
// functions use none of it.
vi.mock("@navaramap/three", () => ({}));

const bindingOf = (
  properties: Record<string, unknown>[],
  objects = properties.map((_, i) => i),
): MotionBinding => ({
  motionId: "motion",
  shader: { vertex: "", uniforms: {}, defines: {}, cacheKey: "" },
  objects: Int32Array.from(objects),
  object: (i) => ({ id: i, properties: properties[i] }),
});

describe("phaseCount", () => {
  it.each([
    [undefined, 1],
    [0, 1],
    [-3, 1],
    [1, 1],
    [4.9, 4],
    [32, 32],
    [33, 32],
    [Number.NaN, 1],
    [Number.POSITIVE_INFINITY, 32],
  ])("takes %s as %i groups", (phases, count) => {
    expect(phaseCount(phases)).toBe(count);
  });
});

describe("phaseGroupOf", () => {
  it.each([
    [0, 4, 0],
    [0.24, 4, 0],
    [0.25, 4, 1],
    [0.99, 4, 3],
    [1, 4, 0],
    [1.5, 4, 2],
    [-0.25, 4, 3],
    [0.999999999, 8, 7],
    ["0.5", 4, 0],
    [undefined, 4, 0],
    [null, 4, 0],
    [Number.NaN, 4, 0],
  ])(
    "puts %s of the cycle among %i groups in group %i",
    (value, count, group) => {
      expect(phaseGroupOf(value, count)).toBe(group);
    },
  );
});

describe("phaseGroups", () => {
  it("puts the objects' positions in the groups in turn without a property", () => {
    const binding = bindingOf([{}, {}, {}, {}, {}], [4, 2, 0, 1, 3]);
    expect(
      phaseGroups(binding, 2, undefined).map((g) => Array.from(g)),
    ).toEqual([
      [0, 2, 4],
      [1, 3],
    ]);
  });

  it("puts each object's position in the group of its property, in the binding's order", () => {
    const binding = bindingOf([
      { phase: 0.75 },
      { phase: 0.1 },
      {},
      { phase: 0.5 },
      { phase: "x" },
    ]);
    expect(phaseGroups(binding, 4, "phase").map((g) => Array.from(g))).toEqual([
      [1, 2, 4],
      [],
      [3],
      [0],
    ]);
  });

  it("gives every object to the one group of a single phase", () => {
    const binding = bindingOf([{ phase: 0.9 }, {}]);
    expect(phaseGroups(binding, 1, "phase").map((g) => Array.from(g))).toEqual([
      [0, 1],
    ]);
  });
});
