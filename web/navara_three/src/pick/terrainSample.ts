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

/** The local up at a world point: the geodetic surface normal, unit length. */
export type LocalUp = (position: WorldPoint) => WorldPoint;

/**
 * Collision detection lifts the camera straight up its local vertical,
 * keeping its orientation, to stay above the ground. A sample a lift moved
 * the camera off still bounds a zoom: on ground seen from above, the view
 * ray of a camera raised by up to the near plane distance meets the ground
 * no nearer than the old point lies along it, less the near plane distance
 * that a zoom-in keeps from it.
 */
export type CameraLift = {
  up: LocalUp;
  /** The near plane distance: the largest lift a sample is kept through. */
  near: () => number;
};

/**
 * Whether the camera turned or moved sideways from the world matrix `from`
 * to `to`; a move along its view direction (-Z) keeps the view ray. With
 * `lift`, a move along the view direction plus a rise straight up the local
 * vertical by at most the near plane distance keeps it too; a move down
 * does not, since the lower view ray can meet the ground nearer.
 */
export function cameraLeftViewRay(
  from: Matrix4,
  to: Matrix4,
  lift?: CameraLift,
): boolean {
  const a = from.elements;
  const b = to.elements;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
    if (Math.abs(a[i] - b[i]) > 1e-9) return true;
  }
  const d = [b[12] - a[12], b[13] - a[13], b[14] - a[14]];
  // The view direction, -Z.
  const f = [-a[8], -a[9], -a[10]];
  const along = d[0] * f[0] + d[1] * f[1] + d[2] * f[2];
  // The move off the view ray.
  const off = [d[0] - along * f[0], d[1] - along * f[1], d[2] - along * f[2]];
  const length = Math.hypot(off[0], off[1], off[2]);
  if (length <= SAME_RAY_M) return false;
  if (!lift) return true;
  // A rise by `rise` up the vertical `n` moves the camera off the ray by
  // `rise` times `n` less its part along the ray.
  const n = lift.up([a[12], a[13], a[14]]);
  const nf = n[0] * f[0] + n[1] * f[1] + n[2] * f[2];
  const m = [n[0] - nf * f[0], n[1] - nf * f[1], n[2] - nf * f[2]];
  const mm = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
  // Looking straight down or up, a rise moves along the ray.
  if (mm < 1e-12) return true;
  const rise = (off[0] * m[0] + off[1] * m[1] + off[2] * m[2]) / mm;
  const rest = Math.hypot(
    off[0] - rise * m[0],
    off[1] - rise * m[1],
    off[2] - rise * m[2],
  );
  return !(rise > 0 && rise <= lift.near() && rest <= SAME_RAY_M);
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
 * the ray, so the point stays on it; a lift of collision detection raises
 * it, see {@link CameraLift}) and the camera has not passed it.
 * Otherwise, and when it is older than {@link TERRAIN_SAMPLE_MAX_AGE_MS}
 * with no readback in flight, it is measured again, blocking; each read it
 * serves starts an async readback when none is in flight.
 */
export class TerrainSampleCache {
  private sample: Sample | null = null;
  private sampledAt = -Infinity;
  private refreshing = false;
  private readonly now: () => number;
  private readonly lift: CameraLift | undefined;

  constructor(
    private readonly pickSync: () => WorldPoint | null,
    private readonly pickAsync: () => Promise<WorldPoint | null>,
    /** The camera's world matrix now. */
    private readonly camera: () => Matrix4,
    options: {
      now?: () => number;
      /** Keeps a sample through a lift of collision detection. */
      lift?: CameraLift;
    } = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.lift = options.lift;
  }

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
      cameraLeftViewRay(sample.pose, camera, this.lift) ||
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
