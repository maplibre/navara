/**
 * How long (ms) a distance sample stays usable after it was taken. Covers the
 * GPU round trip of an async refresh at low frame rates, so a continuous
 * gesture never blocks once its first sample is in.
 */
import type { Matrix4 } from "three";

export const TERRAIN_DISTANCE_MAX_AGE_MS = 250;

/** A camera-to-surface distance, as an input event carries it to the engine. */
export type TerrainDistanceSample = {
  /** `null` when nothing was hit. */
  distance: number | null;
  /**
   * Whether the camera is where it was when the distance was measured. A
   * sample taken before the camera moved is older than the camera's moves,
   * so the engine bounds it by the distance it tracked since.
   */
  current: boolean;
};

/**
 * How the camera moved since a pose: not at all, only along its view
 * direction (a zoom, `forward` meters toward what it looked at, negative
 * when it moved back), or otherwise.
 */
export type CameraMove =
  { kind: "none" } | { kind: "zoom"; forward: number } | { kind: "other" };

/**
 * How the camera moved from the world matrix `from` to `to`. A zoom keeps
 * the orientation and moves the camera along its view direction (-Z), so
 * the surface a sample measured stays on the view ray.
 */
export function cameraMoveBetween(from: Matrix4, to: Matrix4): CameraMove {
  const a = from.elements;
  const b = to.elements;
  if (a.every((v, i) => v === b[i])) return { kind: "none" };
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
    if (Math.abs(a[i] - b[i]) > 1e-9) return { kind: "other" };
  }
  const [dx, dy, dz] = [b[12] - a[12], b[13] - a[13], b[14] - a[14]];
  const along = -(dx * a[8] + dy * a[9] + dz * a[10]);
  const off = Math.sqrt(
    Math.max(0, dx * dx + dy * dy + dz * dz - along * along),
  );
  return off <= 1e-6 * Math.max(Math.abs(along), 1)
    ? { kind: "zoom", forward: along }
    : { kind: "other" };
}

/**
 * Camera-to-surface distance for the input handlers, served from a cache
 * that refreshes without blocking the CPU.
 *
 * High-rate events (wheel, one per few ms) read the cached sample and kick
 * an async readback when none is in flight; only a gesture starting after
 * {@link TERRAIN_DISTANCE_MAX_AGE_MS} of no sampling pays for a blocking
 * readback, once, so its first delta is scaled correctly too. A sample is
 * the distance from the camera pose it was measured at. While the camera has
 * not moved or has only zoomed since, it is served as the distance left from
 * where the camera is (the engine bounds such a sample by the distance it
 * tracked), and as no distance once a zoom carried the camera past the
 * surface it measured; once the camera turned or moved sideways the sample
 * measured another view ray, so it is measured again, blocking.
 */
export class TerrainDistanceCache<Pose> {
  private sample: { distance: number | null; pose: Pose } | null = null;
  private sampledAt = -Infinity;
  private refreshing = false;

  constructor(
    private readonly pickSync: () => number | null,
    private readonly pickAsync: () => Promise<number | null>,
    private readonly cameraPose: () => Pose,
    private readonly cameraMoveSince: (pose: Pose) => CameraMove,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get(): TerrainDistanceSample {
    const now = this.now();
    // A refresh still in flight past the age limit is closer to landing
    // than a blocking sample would be, so it doesn't trigger one.
    if (
      !this.sample ||
      this.cameraMoveSince(this.sample.pose).kind === "other" ||
      (!this.refreshing && now - this.sampledAt > TERRAIN_DISTANCE_MAX_AGE_MS)
    ) {
      this.sample = { distance: this.pickSync(), pose: this.cameraPose() };
      this.sampledAt = now;
    } else {
      this.refresh();
    }
    const { distance } = this.sample;
    const move = this.cameraMoveSince(this.sample.pose);
    // A zoom moved the camera along the view ray toward the measured point.
    const left =
      move.kind === "zoom" && distance !== null
        ? distance - move.forward
        : distance;
    return {
      distance: left !== null && left < 0 ? null : left,
      current: move.kind === "none",
    };
  }

  private refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    const pose = this.cameraPose();
    this.pickAsync().then(
      (distance) => {
        this.refreshing = false;
        this.sample = { distance, pose };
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
