import type { Core } from "@navaramap/engine";
import { describe, expect, it, vi } from "vitest";

import type { FeatureEvaluator } from "./evaluations";
import { Layer, type FeatureSetContent } from "./layer";

// Mock worker module to avoid os.cpus() error in test environment
vi.mock("@navaramap/worker", () => ({}));

/** An evaluator whose transitions the test starts and ends. */
const fakeEvaluator = () => {
  let report: (running: boolean) => void = () => {};
  const evaluator = {
    _onTransitionChange: (callback: (running: boolean) => void) => {
      report = callback;
    },
  } as unknown as FeatureEvaluator;
  return { evaluator, report: (running: boolean) => report(running) };
};

const core = { deleteLayer: () => {} } as unknown as Core;
const content: FeatureSetContent = { type: "3d-tiles", credit: "C" };

describe("Layer feature sets", () => {
  it("drops registered feature sets on delete", () => {
    // Removal events arrive after `delete()`, when the layer can no longer be
    // looked up, so `delete()` itself must release them.
    const layer = new Layer("L", core);
    layer._registerFeatureEvaluator(1n, fakeEvaluator().evaluator, {
      content,
    });
    expect(layer.getFeatureSetContent(1n)).toBe(content);

    layer.delete();
    expect(layer.getFeatureSetContent(1n)).toBeUndefined();
    expect(layer._getFeatureEvaluator(1n)).toBeUndefined();
  });
});

describe("Layer transition events", () => {
  it("emits transitionStart when the first feature set starts and transitionEnd when the last ends", () => {
    const layer = new Layer("layer", {} as Core);
    const first = fakeEvaluator();
    const second = fakeEvaluator();
    layer._registerFeatureEvaluator(1n, first.evaluator);
    layer._registerFeatureEvaluator(2n, second.evaluator);
    const events: string[] = [];
    layer.on("transitionStart", () => events.push("start"));
    layer.on("transitionEnd", () => events.push("end"));

    first.report(true);
    second.report(true);
    first.report(false);
    expect(events).toEqual(["start"]);

    second.report(false);
    expect(events).toEqual(["start", "end"]);
  });

  it("ends the transitions of a feature set removed while they run", () => {
    const layer = new Layer("layer", {} as Core);
    const set = fakeEvaluator();
    layer._registerFeatureEvaluator(1n, set.evaluator);
    const onEnd = vi.fn();
    layer.on("transitionEnd", onEnd);
    set.report(true);

    layer._unregisterFeatureEvaluator(1n);

    expect(onEnd).toHaveBeenCalledOnce();
  });
});

describe("Layer.forceUpdate", () => {
  /** An evaluator holding the given batch ids, recording its restrictions. */
  const setOf = (featureSetId: bigint, batchIds: number[]) => {
    const restrictions: (readonly number[] | undefined)[] = [];
    const evaluator = {
      featureSetId,
      _onTransitionChange: () => {},
      _batchIndicesOf: (ids: ReadonlySet<number>) =>
        batchIds.flatMap((b, i) => (ids.has(b) ? [i] : [])),
      _restrictTo: (indices: readonly number[] | undefined) => {
        restrictions.push(indices);
      },
    } as unknown as FeatureEvaluator;
    return { evaluator, restrictions };
  };

  const layerWith = (...sets: ReturnType<typeof setOf>[]) => {
    const layer = new Layer("layer", {} as Core);
    sets.forEach((set, i) => {
      layer._registerFeatureEvaluator(BigInt(i), set.evaluator);
    });
    const updated: bigint[] = [];
    const batchIds: (ReadonlySet<number> | undefined)[] = [];
    layer.on("featureUpdated", (params) => {
      updated.push(params.featureSetId);
      batchIds.push(params.batchIds);
    });
    return { layer, updated, batchIds };
  };

  it("updates only the feature sets holding the given features, limited to them", () => {
    const a = setOf(0n, [1, 2]);
    const b = setOf(1n, [3, 4]);
    const { layer, updated, batchIds } = layerWith(a, b);

    layer.forceUpdate({ batchIds: [undefined, 4] });
    expect(layer._processFeatureUpdates(0)).toBe(true);

    expect(updated).toEqual([1n]);
    expect(batchIds).toEqual([new Set([4])]);
    expect(b.restrictions).toEqual([[1], undefined]);
    expect(a.restrictions).toEqual([]);
    expect(layer._processFeatureUpdates(0)).toBe(false);
  });

  it("updates every feature set without a limit when a whole update is pending", () => {
    const a = setOf(0n, [1, 2]);
    const b = setOf(1n, [3, 4]);
    const { layer, updated, batchIds } = layerWith(a, b);

    layer.forceUpdate({ batchIds: [4] });
    layer.forceUpdate();
    layer._processFeatureUpdates(0);

    expect(updated).toEqual([0n, 1n]);
    expect(batchIds).toEqual([undefined, undefined]);
    expect(b.restrictions).toEqual([]);
    expect(layer._processFeatureUpdates(0)).toBe(false);
  });
});
