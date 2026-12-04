import type { Core } from "@navaramap/engine";
import { BufferGeometry, MeshBasicMaterial } from "three";
import invariant from "tiny-invariant";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  batchBaseIndex,
  getBatchDataTexture,
  getBatchTextureLayout,
  type BatchTextureSupport,
} from "../batchTexture";
import { FeatureEvaluator } from "../evaluations";
import { Layer } from "../layer";
import type { LayersManager } from "../layersManager";
import { BatchedFeatureMesh } from "../mesh";

import type { FeatureHandler } from "./context";
import { handleFeatureVisibilityChangedEventByLayerId } from "./featureEvent";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

class TransitionMesh extends BatchedFeatureMesh<
  BufferGeometry,
  MeshBasicMaterial
> {
  _getBatchTextureSupport(): BatchTextureSupport {
    return {
      scalars: ["extrudedHeight"],
      transitions: ["extrudedHeight"],
    };
  }
}

const handler = {
  readAllBatchedProperties: (
    _: bigint,
    callback: (index: number, batchId: number, properties: object) => void,
  ) => callback(0, 0, {}),
} as unknown as FeatureHandler;

describe("handleFeatureVisibilityChangedEventByLayerId", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * The `extrudedHeight` transition that one feature, evaluated before, runs
   * after the evaluation that follows its set's visibility changing to
   * `visible`: its start value, start time and duration (0 when none runs).
   */
  const riseAfterVisibility = (visible: boolean) => {
    const mesh = new TransitionMesh(
      new BufferGeometry(),
      new MeshBasicMaterial(),
    );
    mesh.batchLength = 1;
    mesh._setBatchIndex(new Float32Array([0]), 1);
    mesh._initBatchedMaterial();
    const evaluator = new FeatureEvaluator(handler, "layer", 1n, mesh);
    const layer = new Layer("layer", {} as Core);
    layer._registerFeatureEvaluator(1n, evaluator);
    const layersManager = { get: () => layer } as unknown as LayersManager;
    vi.spyOn(performance, "now").mockReturnValue(0);
    evaluator.evaluate(() => ({ extrudedHeight: 10 }));

    handleFeatureVisibilityChangedEventByLayerId(
      layersManager,
      "layer",
      1n,
      visible,
    );
    evaluator.evaluate(() => ({
      extrudedHeight: 10,
      transition: { extrudedHeight: { duration: 300 } },
    }));

    const texture = getBatchDataTexture(mesh.material);
    const layout = getBatchTextureLayout(mesh.material);
    invariant(texture && layout);
    const data = texture.image.data as Float32Array;
    const timing = layout.getVec3Row("extrudedHeightTiming");
    const from = layout.getScalarSlot("extrudedHeightFrom");
    if (timing === undefined || !from) return { duration: 0 };
    const base = batchBaseIndex(1, 1, 0, timing);
    return {
      from: data[batchBaseIndex(1, 1, 0, from.row) + from.comp],
      start: data[base],
      duration: data[base + 1],
    };
  };

  it("enters the features of a set shown again on the evaluation that follows", () => {
    // From the layer's value, though the feature already has the target.
    expect(riseAfterVisibility(true)).toEqual({
      from: 0,
      start: 0,
      duration: 300,
    });
    expect(riseAfterVisibility(false).duration).toBe(0);
  });
});
