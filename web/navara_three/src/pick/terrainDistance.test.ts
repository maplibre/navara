import { Matrix4, Quaternion, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";

import {
  cameraMoveBetween,
  TERRAIN_DISTANCE_MAX_AGE_MS,
  TerrainDistanceCache,
} from "./terrainDistance";

/** How far each `zoomCamera` moves the camera toward what it looks at. */
const ZOOM_STEP = 10;

function setup() {
  let now = 0;
  // The camera pose, as a number that grows whenever the camera moves, and
  // the pose of the last move that was not a zoom; every move since that
  // pose was a zoom of `ZOOM_STEP` meters.
  let pose = 0;
  let turnedAt = 0;
  const pending: ((d: number | null) => void)[] = [];
  const pickSync = vi.fn(() => 100);
  const pickAsync = vi.fn(
    () => new Promise<number | null>((resolve) => pending.push(resolve)),
  );
  const cache = new TerrainDistanceCache(
    pickSync,
    pickAsync,
    () => pose,
    (p) =>
      p === pose
        ? { kind: "none" as const }
        : p < turnedAt
          ? { kind: "other" as const }
          : { kind: "zoom" as const, forward: (pose - p) * ZOOM_STEP },
    () => now,
  );
  return {
    cache,
    pickSync,
    pickAsync,
    advance: (ms: number) => {
      now += ms;
    },
    zoomCamera: () => {
      pose += 1;
    },
    turnCamera: () => {
      pose += 1;
      turnedAt = pose;
    },
    resolveAll: async (d: number | null) => {
      for (const r of pending.splice(0)) r(d);
      await Promise.resolve();
    },
  };
}

describe("TerrainDistanceCache", () => {
  it("samples synchronously on the first read", () => {
    const { cache, pickSync, pickAsync } = setup();
    expect(cache.get()).toEqual({ distance: 100, current: true });
    expect(pickSync).toHaveBeenCalledTimes(1);
    expect(pickAsync).not.toHaveBeenCalled();
  });

  it("serves a burst from the cache with one async refresh in flight", () => {
    const { cache, pickSync, pickAsync, advance } = setup();
    cache.get();
    for (let i = 0; i < 10; i++) {
      advance(5);
      expect(cache.get().distance).toBe(100);
    }
    expect(pickSync).toHaveBeenCalledTimes(1);
    expect(pickAsync).toHaveBeenCalledTimes(1);
  });

  it("adopts the async result and starts the next refresh", async () => {
    const { cache, pickAsync, advance, resolveAll } = setup();
    cache.get();
    advance(5);
    cache.get();
    await resolveAll(80);
    advance(5);
    expect(cache.get().distance).toBe(80);
    expect(pickAsync).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the cache while a refresh outlives the age limit", () => {
    const { cache, pickSync, advance } = setup();
    cache.get();
    advance(5);
    cache.get();
    advance(TERRAIN_DISTANCE_MAX_AGE_MS);
    expect(cache.get().distance).toBe(100);
    expect(pickSync).toHaveBeenCalledTimes(1);
  });

  it("re-samples synchronously after the age limit with no refresh in flight", async () => {
    const { cache, pickSync, advance, resolveAll } = setup();
    cache.get();
    advance(5);
    cache.get();
    await resolveAll(80);
    pickSync.mockReturnValue(30);
    advance(TERRAIN_DISTANCE_MAX_AGE_MS + 1);
    expect(cache.get().distance).toBe(30);
    expect(pickSync).toHaveBeenCalledTimes(2);
  });

  it("serves a sample taken before the camera zoomed as the distance left, not current", async () => {
    const { cache, advance, zoomCamera, resolveAll } = setup();
    cache.get();
    zoomCamera();
    advance(5);
    expect(cache.get()).toEqual({ distance: 100 - ZOOM_STEP, current: false });
    // The readback was requested after the zoom; another zoom follows
    // before it lands.
    zoomCamera();
    await resolveAll(80);
    advance(5);
    expect(cache.get()).toEqual({ distance: 80 - ZOOM_STEP, current: false });
    // The camera stays put until the next readback lands.
    await resolveAll(60);
    advance(5);
    expect(cache.get()).toEqual({ distance: 60, current: true });
  });

  it("measures again, blocking, once the camera turned since the sample", async () => {
    const { cache, pickSync, advance, zoomCamera, turnCamera, resolveAll } =
      setup();
    cache.get();
    zoomCamera();
    advance(5);
    cache.get();
    turnCamera();
    advance(5);
    pickSync.mockReturnValue(70);
    expect(cache.get()).toEqual({ distance: 70, current: true });
    expect(pickSync).toHaveBeenCalledTimes(2);
    // A readback requested before the turn lands later; the next read
    // measures again instead of serving it.
    await resolveAll(80);
    advance(5);
    pickSync.mockReturnValue(65);
    expect(cache.get()).toEqual({ distance: 65, current: true });
  });

  it("serves a sample as the distance left after a zoom, and as no distance once passed", () => {
    // The camera looks down its -Z axis from the origin; the surface was
    // measured 100 m ahead. Without collision detection it passes that
    // surface.
    const camera = new Matrix4();
    const cache = new TerrainDistanceCache(
      () => 100,
      () => new Promise<number | null>(() => {}),
      () => camera.clone(),
      (pose) => cameraMoveBetween(pose, camera),
      () => 0,
    );
    expect(cache.get()).toEqual({ distance: 100, current: true });
    camera.makeTranslation(0, 0, -60);
    expect(cache.get()).toEqual({ distance: 40, current: false });
    // At the surface, not past it, as the engine counts it.
    camera.makeTranslation(0, 0, -100);
    expect(cache.get()).toEqual({ distance: 0, current: false });
    camera.makeTranslation(0, 0, -110);
    expect(cache.get()).toEqual({ distance: null, current: false });
    // Zooming back out in front of the surface serves it again, from where
    // the camera is.
    camera.makeTranslation(0, 0, 40);
    expect(cache.get()).toEqual({ distance: 140, current: false });
  });

  it("recovers from a failed refresh", async () => {
    let now = 0;
    const pickSync = vi.fn(() => 100);
    const pickAsync = vi.fn(() => Promise.reject(new Error("disposed")));
    const cache = new TerrainDistanceCache(
      pickSync,
      pickAsync,
      () => 0,
      () => ({ kind: "none" as const }),
      () => now,
    );
    cache.get();
    now += 5;
    cache.get();
    await Promise.resolve();
    await Promise.resolve();
    now += 5;
    cache.get();
    expect(pickAsync).toHaveBeenCalledTimes(2);
  });
});

describe("cameraMoveBetween", () => {
  const pose = (position: Vector3, quaternion = new Quaternion()) =>
    new Matrix4().compose(position, quaternion, new Vector3(1, 1, 1));
  const looking = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.7);
  const from = pose(new Vector3(1000, 2000, 3000), looking);
  // The camera looks down its -Z axis.
  const forward = new Vector3(0, 0, -1).applyQuaternion(looking);

  it("tells a camera that did not move", () => {
    expect(cameraMoveBetween(from, from.clone())).toEqual({ kind: "none" });
  });

  it("tells a move along the view direction, either way, as a zoom", () => {
    for (const step of [-500, 0.001, 2000]) {
      const to = pose(
        new Vector3(1000, 2000, 3000).addScaledVector(forward, step),
        looking,
      );
      const move = cameraMoveBetween(from, to);
      expect(move.kind).toBe("zoom");
      expect(move.kind === "zoom" && move.forward).toBeCloseTo(step, 6);
    }
  });

  it("tells a turn or a sideways move from a zoom", () => {
    const turned = new Quaternion()
      .setFromAxisAngle(new Vector3(0, 1, 0), 1e-4)
      .multiply(looking);
    expect(
      cameraMoveBetween(from, pose(new Vector3(1000, 2000, 3000), turned)),
    ).toEqual({ kind: "other" });
    const sideways = new Vector3(1000, 2000, 3000)
      .addScaledVector(forward, 500)
      .add(new Vector3(0.01, 0, 0));
    expect(cameraMoveBetween(from, pose(sideways, looking))).toEqual({
      kind: "other",
    });
  });
});
