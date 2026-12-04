import { describe, expect, it } from "vitest";

import { triangleModel } from "./__fixtures__/triangleModel";
import { parseGlb, writeGlb } from "./glb";
import { prepareTreeModel } from "./model";

describe("prepareTreeModel", () => {
  it("flattens mesh nodes and measures the model", () => {
    const model = prepareTreeModel(triangleModel());
    expect(model.parts).toHaveLength(1);
    expect(model.parts[0].t).toEqual([0, 1, 0]);
    expect(model.parts[0].s).toEqual([2, 2, 2]);
    expect(model.height).toBe(3);
    expect(model.radius).toBe(2);
  });

  it("rejects a model whose data lies outside the GLB", () => {
    const { json, bin } = parseGlb(triangleModel());
    json.buffers[0].uri = "tree.bin";
    expect(() => prepareTreeModel(writeGlb(json, bin))).toThrow(
      "the model must keep its data in the GLB's own buffer",
    );
  });
});
