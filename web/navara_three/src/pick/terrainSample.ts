import type { Matrix4 } from "three";

/**
 * How long (ms) a sample stays usable after it was taken. Covers the GPU
 * round trip of an async refresh at low frame rates, so a continuous gesture
 * never blocks once its first sample is in.
 */
export const TERRAIN_SAMPLE_MAX_AGE_MS = 250;

/**
 * How far (m) the camera may move sideways of the view ray a sample was
 * measured on and still keep it: rounding only. The engine counts a point
 * up to ten times as far off its view ray (`ON_VIEW_RAY`), so it counts
 * every point the cache serves.
 */
const SAME_RAY_M = 1e-4;

/** A world-space point, `[x, y, z]`. */
export type WorldPoint = [number, number, number];

/** What the frontend measured at the center of the view, as an input event carries it to the engine. */
export type TerrainSample = {
  /**
   * The surface point hit, in world space, on the view ray of the camera it
   * was measured from; `null` when nothing was hit. The engine measures the
   * distance left to it along the view ray from where the camera is when
   * the input applies.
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
  return off > SAME_RAY_M;
}

/**
 * `point` placed on the view ray (-Z) of the camera with the world matrix
 * `camera`, at the distance along the ray it lies at; `null` when it lies
 * behind the camera.
 *
 * The pick reads the depth of the texel nearest the center of the view,
 * whose ray lies up to about half a device pixel off the view ray. The
 * distance along the view ray is that texel's view depth, the value the
 * depth buffer holds; the distance to the point itself would be longer by a
 * factor under 1 + 1e-6, so the two differ by nothing that matters, and the
 * depth is the one measured.
 */
export function onViewRay(
  point: WorldPoint,
  camera: Matrix4,
): WorldPoint | null {
  const e = camera.elements;
  // The view direction, -Z.
  const [fx, fy, fz] = [-e[8], -e[9], -e[10]];
  const along =
    (point[0] - e[12]) * fx + (point[1] - e[13]) * fy + (point[2] - e[14]) * fz;
  if (along <= 0) return null;
  return [e[12] + fx * along, e[13] + fy * along, e[14] + fz * along];
}

/** Whether `point` lies behind the camera with the world matrix `camera`. */
function behind(point: WorldPoint, camera: Matrix4): boolean {
  const e = camera.elements;
  return (
    (point[0] - e[12]) * e[8] +
      (point[1] - e[13]) * e[9] +
      (point[2] - e[14]) * e[10] >=
    0
  );
}

type Sample = { point: WorldPoint | null; pose: Matrix4 };

/**
 * The surface point at the center of the view for the input handlers, served
 * from a cache that refreshes without blocking the CPU.
 *
 * A sample is the point measured, placed on the view ray of the camera it
 * was measured from ({@link onViewRay}), with that pose. It is served while
 * the camera has not turned or moved sideways since (a zoom moves it along
 * the ray, so the point stays on it) and the camera has not passed it.
 * Otherwise, and when it is older than {@link TERRAIN_SAMPLE_MAX_AGE_MS}
 * with no readback in flight, it is measured again, blocking; each read it
 * serves starts an async readback when none is in flight.
 */
export class TerrainSampleCache {
  private sample: Sample | null = null;
  private sampledAt = -Infinity;
  private refreshing = false;

  constructor(
    private readonly pickSync: () => WorldPoint | null,
    private readonly pickAsync: () => Promise<WorldPoint | null>,
    /** The camera's world matrix now. */
    private readonly camera: () => Matrix4,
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
      const pose = this.camera().clone();
      this.sample = { point: this.placed(this.pickSync(), pose), pose };
      this.sampledAt = now;
    } else {
      this.refresh();
    }
    return { point: this.sample.point };
  }

  /** Whether `sample` no longer stands for the center of the view. */
  private left(sample: Sample): boolean {
    const camera = this.camera();
    return (
      cameraLeftViewRay(sample.pose, camera) ||
      (sample.point !== null && behind(sample.point, camera))
    );
  }

  private placed(point: WorldPoint | null, pose: Matrix4): WorldPoint | null {
    return point && onViewRay(point, pose);
  }

  private refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    // The pose the readback measures from: the pick snapshots the camera as
    // it starts.
    const pose = this.camera().clone();
    this.pickAsync().then(
      (point) => {
        this.refreshing = false;
        this.sample = { point: this.placed(point, pose), pose };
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
