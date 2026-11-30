import { Unimplemented } from "@navaramap/core";
import {
  BufferAttribute,
  BufferGeometry,
  Material,
  Mesh,
  Object3D,
  type Vector2,
  type NormalBufferAttributes,
} from "three";
import invariant from "tiny-invariant";

import {
  BATCHED_ATTRIBUTE_NAMES,
  batchTransitionDefault,
  initBatchedMaterial,
  setBatchTransitionListener,
  updateBatchAttribute,
  updateBatchTransition,
  type BatchedAttributeName,
  type BatchTextureSupport,
  type BatchTransitionKey,
  type BatchTransitionStart,
  type BatchTransitionTiming,
  type BatchTransitionValue,
} from "../batchTexture";
import type { CustomObject3DEventMap } from "../object3DEvent";

import { PickableMesh } from "./pickableMesh";

export type BatchedFeatureAttributes<
  Attr extends NormalBufferAttributes = NormalBufferAttributes,
> = {
  _batchid?: BufferAttribute;
} & Attr;

export class BatchedFeatureMesh<
  Buf extends BufferGeometry<BatchedFeatureAttributes> =
    BufferGeometry<BatchedFeatureAttributes>,
  M extends Material = Material,
  E extends CustomObject3DEventMap = CustomObject3DEventMap,
>
  extends Mesh<Buf, M, E>
  implements PickableMesh
{
  batchLength?: number;
  /** Told when the transitions of this mesh start running and when they end. */
  _onTransitionChange?: (running: boolean) => void;
  static _isBatchedAttributeName(v: string): v is BatchedAttributeName {
    return BATCHED_ATTRIBUTE_NAMES.includes(v as BatchedAttributeName);
  }

  _setBatchIndex(
    batchIndex: Float32Array | null | undefined,
    size: number | null | undefined,
  ) {
    if (!batchIndex || !size) return;

    // Align to B3DM attribute: https://github.com/CesiumGS/3d-tiles/blob/492adb06b00870d9ee99b8d97c261a466783034c/specification/TileFormats/Batched3DModel/README.adoc#binary-gltf
    // TODO: However this need to be migrated to v1.1 in the future
    this.geometry.setAttribute(
      "_batchid",
      new BufferAttribute(batchIndex, size),
    );
  }

  /**
   * This mesh type's batch-texture capability (see the receiver rule on
   * {@link BatchTextureSupport} in batchTexture/support.ts).
   */
  _getBatchTextureSupport(): BatchTextureSupport {
    throw new Unimplemented();
  }

  _initBatchedMaterial() {
    initBatchedMaterial(this.material, {
      ...this._getBatchTextureSupport(),
      batchLength: 0,
    });
    // A draped mesh re-bakes its tiles on `needsUpdate`, so a running
    // transition has to dispatch it on every frame.
    setBatchTransitionListener(this.material, {
      start: () => this._onTransitionChange?.(true),
      frame: () => this.needsUpdate(),
      end: () => this._onTransitionChange?.(false),
    });
  }

  _initBatchDataTexture(): void {
    invariant(this.batchLength != null);

    initBatchedMaterial(this.material, {
      ...this._getBatchTextureSupport(),
      batchLength: this.batchLength,
    });
  }

  /** Returns whether the write landed (see {@link updateBatchAttribute}). */
  _updateBatchAttribute(
    batchId: number,
    attribute: BatchedAttributeName,
    value: number | number[] | boolean,
  ): boolean {
    const wrote = updateBatchAttribute(
      this.material,
      batchId,
      attribute,
      value,
    );

    if (wrote) this.needsUpdate();
    return wrote;
  }

  /**
   * Starts a transition of one batch (see {@link updateBatchTransition}).
   * Returns whether anything was written.
   */
  _updateBatchTransition(
    batchId: number,
    key: BatchTransitionKey,
    to: BatchTransitionValue,
    start: BatchTransitionStart,
    timing: BatchTransitionTiming,
    now: number,
  ): boolean {
    const wrote = updateBatchTransition(
      this.material,
      batchId,
      key,
      to,
      start,
      timing,
      now,
    );

    if (wrote) this.needsUpdate();
    return wrote;
  }

  /**
   * Writes into `out` the value of `key` the layer draws a feature with when
   * no evaluation set it, as the batch data texture stores it: where a
   * transition starts when the feature enters.
   */
  _layerTransitionValue(key: BatchTransitionKey, out: number[]): void {
    batchTransitionDefault(key, out);
  }

  needsUpdate() {
    this.dispatchEvent({ type: "needsUpdate" } as any); // Events aren't inferred well.
  }

  onBeforePicking(_pickingCoord?: Vector2) {
    this.material.userData.uPickable.value = 1.0;
    this.needsUpdate();
  }

  onAfterPicking() {
    this.material.userData.uPickable.value = 0.0;
    this.needsUpdate();
  }

  getRenderable(): Object3D {
    return this;
  }

  clone() {
    return new BatchedFeatureMesh(this.geometry, this.material) as this;
  }
}
