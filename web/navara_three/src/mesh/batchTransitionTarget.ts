import type { Material } from "three";

import type {
  BatchTransitionKey,
  BatchTransitionStart,
  BatchTransitionTiming,
  BatchTransitionValue,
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
};
