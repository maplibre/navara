/**
 * How long (ms) a sample stays usable after it was taken. Covers the GPU
 * round trip of an async refresh at low frame rates, so a continuous gesture
 * never blocks once its first sample is in.
 */
import type { Matrix4 } from "three";

export const TERRAIN_SAMPLE_MAX_AGE_MS = 250;

/** A world-space point, `[x, y, z]`. */
export type WorldPoint = [number, number, number];

/** What the frontend measured at the center of the view, as an input event carries it to the engine. */
export type TerrainSample = {
  /**
   * The surface point hit, in world space; `null` when nothing was hit. The
   * engine measures the distance left to it along the view ray from where
   * the camera is when the input applies.
   */
  point: WorldPoint | null;
};

/**
 * Whether the camera turned or moved sideways from the world matrix `from`
 * to `to`; a move along its view direction (-Z) keeps the view ray.
 */
export function cameraLeftViewRay(from: Matrix4, to: Matrix4): boolean {
  const a = from.elements;
  const b = to.elements;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
    if (Math.abs(a[i] - b[i]) > 1e-9) return true;
  }
  const [dx, dy, dz] = [b[12] - a[12], b[13] - a[13], b[14] - a[14]];
  const along = -(dx * a[8] + dy * a[9] + dz * a[10]);
  const off = Math.sqrt(
    Math.max(0, dx * dx + dy * dy + dz * dz - along * along),
  );
  return off > 1e-6 * Math.max(Math.abs(along), 1);
}

/**
 * Whether `point` lies behind the camera with the world matrix `camera`, or
 * more than `pixelAngle` (radians) off its view direction (-Z).
 */
export function pointLeftView(
  point: WorldPoint,
  camera: Matrix4,
  pixelAngle: number,
): boolean {
  const e = camera.elements;
  const [dx, dy, dz] = [point[0] - e[12], point[1] - e[13], point[2] - e[14]];
  const along = -(dx * e[8] + dy * e[9] + dz * e[10]);
  if (along <= 0) return true;
  const off = Math.sqrt(
    Math.max(0, dx * dx + dy * dy + dz * dz - along * along),
  );
  return off > Math.tan(pixelAngle) * along;
}

/**
 * The surface point at the center of the view for the input handlers, served
 * from a cache that refreshes without blocking the CPU.
 *
 * High-rate events (wheel, two-finger moves) read the cached sample and kick
 * an async readback when none is in flight; only a gesture starting after
 * {@link TERRAIN_SAMPLE_MAX_AGE_MS} of no sampling pays for a blocking
 * readback, once, so its first delta is scaled correctly too. A sample is
 * the world point hit, served as is while it stays within a pixel of the
 * view direction: a zoom, a tilt or a rotation about it keeps it there.
 * Once it left that pixel or lies behind the camera, or once the camera
 * turned or moved sideways since a sample that hit nothing, it is measured
 * again, blocking.
 */
export class TerrainSampleCache {
  private sample: { point: WorldPoint | null; pose: Matrix4 } | null = null;
  private sampledAt = -Infinity;
  private refreshing = false;

  constructor(
    private readonly pickSync: () => WorldPoint | null,
    private readonly pickAsync: () => Promise<WorldPoint | null>,
    /** The camera's world matrix now. */
    private readonly camera: () => Matrix4,
    /** The angle one pixel spans at the center of the canvas, in radians. */
    private readonly pixelAngle: () => number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get(): TerrainSample {
    const now = this.now();
    // A refresh still in flight past the age limit is closer to landing
    // than a blocking sample would be, so it doesn't trigger one.
    if (
      !this.sample ||
      this.left(this.sample) ||
      (!this.refreshing && now - this.sampledAt > TERRAIN_SAMPLE_MAX_AGE_MS)
    ) {
      this.sample = { point: this.pickSync(), pose: this.camera().clone() };
      this.sampledAt = now;
    } else {
      this.refresh();
    }
    return { point: this.sample.point };
  }

  /** Whether `sample` no longer stands for the center of the view. */
  private left(sample: { point: WorldPoint | null; pose: Matrix4 }): boolean {
    const camera = this.camera();
    return sample.point
      ? pointLeftView(sample.point, camera, this.pixelAngle())
      : cameraLeftViewRay(sample.pose, camera);
  }

  private refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    const pose = this.camera().clone();
    this.pickAsync().then(
      (point) => {
        this.refreshing = false;
        this.sample = { point, pose };
        this.sampledAt = this.now();
      },
      () => {
        // The readback failed (e.g. the renderer was disposed mid-flight);
        // the next `get` past the age limit falls back to a sync sample.
        this.refreshing = false;
      },
    );
  }
}
