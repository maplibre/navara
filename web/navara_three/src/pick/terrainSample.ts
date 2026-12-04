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
 * How the camera moved since a pose: not at all, only along its view
 * direction (a zoom), or otherwise.
 */
export type CameraMove = "none" | "zoom" | "other";

/**
 * How the camera moved from the world matrix `from` to `to`. A zoom keeps
 * the orientation and moves the camera along its view direction (-Z), so
 * the surface a sample measured stays on the view ray.
 */
export function cameraMoveBetween(from: Matrix4, to: Matrix4): CameraMove {
  const a = from.elements;
  const b = to.elements;
  if (a.every((v, i) => v === b[i])) return "none";
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
    if (Math.abs(a[i] - b[i]) > 1e-9) return "other";
  }
  const [dx, dy, dz] = [b[12] - a[12], b[13] - a[13], b[14] - a[14]];
  const along = -(dx * a[8] + dy * a[9] + dz * a[10]);
  const off = Math.sqrt(
    Math.max(0, dx * dx + dy * dy + dz * dz - along * along),
  );
  return off <= 1e-6 * Math.max(Math.abs(along), 1) ? "zoom" : "other";
}

/**
 * The surface point at the center of the view for the input handlers, served
 * from a cache that refreshes without blocking the CPU.
 *
 * High-rate events (wheel, two-finger moves) read the cached sample and kick
 * an async readback when none is in flight; only a gesture starting after
 * {@link TERRAIN_SAMPLE_MAX_AGE_MS} of no sampling pays for a blocking
 * readback, once, so its first delta is scaled correctly too. A sample is
 * the world point hit, which stays on the view ray while the camera only
 * zooms, so it is served as is; once the camera turned or moved sideways the
 * point lies off the view ray, so it is measured again, blocking.
 */
export class TerrainSampleCache<Pose> {
  private sample: { point: WorldPoint | null; pose: Pose } | null = null;
  private sampledAt = -Infinity;
  private refreshing = false;

  constructor(
    private readonly pickSync: () => WorldPoint | null,
    private readonly pickAsync: () => Promise<WorldPoint | null>,
    private readonly cameraPose: () => Pose,
    private readonly cameraMoveSince: (pose: Pose) => CameraMove,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get(): TerrainSample {
    const now = this.now();
    // A refresh still in flight past the age limit is closer to landing
    // than a blocking sample would be, so it doesn't trigger one.
    if (
      !this.sample ||
      this.cameraMoveSince(this.sample.pose) === "other" ||
      (!this.refreshing && now - this.sampledAt > TERRAIN_SAMPLE_MAX_AGE_MS)
    ) {
      this.sample = { point: this.pickSync(), pose: this.cameraPose() };
      this.sampledAt = now;
    } else {
      this.refresh();
    }
    return { point: this.sample.point };
  }

  private refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    const pose = this.cameraPose();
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
