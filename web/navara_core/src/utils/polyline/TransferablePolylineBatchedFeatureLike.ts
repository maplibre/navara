import type {
  CRS,
  ReturnedTransferablePolylineBatchedFeature,
  TransferablePolylineBatchedFeature,
} from "@navaramap/engine";

import type { RemoveFreeRecursively } from "../../types";

export class TransferablePolylineBatchedFeatureLike implements RemoveFreeRecursively<TransferablePolylineBatchedFeature> {
  points: Float64Array;
  points_sizes: Uint32Array;
  batch_ids: Uint32Array;
  batch_indices: Uint32Array;
  /**
   * Per polyline, its flag byte, passed through to the worker untouched: see
   * the Rust `navara_geometry::PolylineFlags` for its bits (a polygon ring,
   * and which ends are the line's own rather than tile clip cuts).
   */
  line_flags: Uint8Array;
  /**
   * Per polyline, where its first and last position lie on the whole line it
   * was cut from, as fractions of that line's length; negative when unknown.
   * Empty when no polyline knows it.
   */
  line_progress: Float32Array;
  crs: CRS;
  length: number;

  constructor(t: ReturnedTransferablePolylineBatchedFeature) {
    this.points = t.transferPoints();
    this.points_sizes = t.transferPointsSizes();
    this.batch_ids = t.transferBatchIds();
    this.batch_indices = t.transferBatchIndices();
    this.line_flags = t.transferLineFlags();
    this.line_progress = t.transferLineProgress();
    this.crs = t.crs();
    this.length = t.length();
  }

  setPoints(_byte_length: number, _f: () => void): void {}
  setPointsSizes(_byte_length: number, _f: () => void): void {}
  setBatchIds(_byte_length: number, _f: () => void): void {}
  setBatchIndices(_length: number, _f: () => void) {}
  setLineFlags(_byte_length: number, _f: () => void): void {}
  setLineProgress(_byte_length: number, _f: () => void): void {}

  transferPoints(): Float64Array {
    throw new Error();
  }
  transferPointsSizes(): Uint32Array {
    throw new Error();
  }
  transferBatchIds(): Uint32Array {
    throw new Error();
  }
  transferBatchIndices(): Uint32Array {
    throw new Error();
  }
  transferLineFlags(): Uint8Array {
    throw new Error();
  }
  transferLineProgress(): Float32Array {
    throw new Error();
  }
}
