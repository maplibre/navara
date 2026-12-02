import type { Material } from "three";

import {
  setBatchTransitionListener,
  updateBatchTransition,
  type BatchTransitionKey,
  type BatchTransitionStart,
  type BatchTransitionTiming,
  type BatchTransitionValue,
} from "../batchTexture";

/**
 * A mesh, or one part of a mesh, that `FeatureEvaluator` starts per-feature
 * transitions on.
 */
export type BatchTransitionTarget = {
  readonly material: Material;
  /**
   * Starts a transition of one batch (see `updateBatchTransition`). Returns
   * whether anything was written.
   */
  _updateBatchTransition(
    batchId: number,
    key: BatchTransitionKey,
    to: BatchTransitionValue,
    start: BatchTransitionStart,
    timing: BatchTransitionTiming,
    now: number,
  ): boolean;
  /**
   * Writes into `out` the value of `key` the mesh draws a feature with when
   * no evaluation set it, as the batch data texture stores it: where a
   * transition starts when the feature enters.
   */
  _layerTransitionValue(key: BatchTransitionKey, out: number[]): void;
  /**
   * Whether the feature is shown now, for a mesh that keeps its visibility
   * outside the batch data texture. Without it, the texture's `show` decides.
   */
  _isShown?(batchId: number): boolean;
};

/**
 * The target of a mesh whose batch data texture `material` holds, telling
 * `onChange` when its transitions start running and when they end.
 */
export function createBatchTransitionTarget(
  material: Material,
  layerValue: BatchTransitionTarget["_layerTransitionValue"],
  onChange: (running: boolean) => void,
): BatchTransitionTarget {
  setBatchTransitionListener(material, {
    start: () => onChange(true),
    frame: () => {},
    end: () => onChange(false),
  });
  return {
    material,
    _updateBatchTransition: (batchId, key, to, start, timing, now) =>
      updateBatchTransition(material, batchId, key, to, start, timing, now),
    _layerTransitionValue: layerValue,
  };
}
