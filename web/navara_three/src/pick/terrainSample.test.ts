import { Matrix4, Quaternion, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";

import {
  cameraMoveBetween,
  TERRAIN_SAMPLE_MAX_AGE_MS,
  TerrainSampleCache,
  type WorldPoint,
} from "./terrainSample";

/** A point the picker hits, told apart by its x. */
const at = (x: number): WorldPoint => [x, 0, 0];

function setup() {
  let now = 0;
  // The camera pose, as a number that grows whenever the camera moves, and
  // the pose of the last move that was not a zoom.
  let pose = 0;
  let turnedAt = 0;
  const pending: ((p: WorldPoint | null) => void)[] = [];
  const pickSync = vi.fn((): WorldPoint | null => at(100));
  const pickAsync = vi.fn(
    () => new Promise<WorldPoint | null>((resolve) => pending.push(resolve)),
  );
  const cache = new TerrainSampleCache(
    pickSync,
    pickAsync,
    () => pose,
    (p) => (p === pose ? "none" : p < turnedAt ? "other" : "zoom"),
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
    resolveAll: async (p: WorldPoint | null) => {
      for (const r of pending.splice(0)) r(p);
      await Promise.resolve();
    },
  };
}

describe("TerrainSampleCache", () => {
  it("samples synchronously on the first read", () => {
    const { cache, pickSync, pickAsync } = setup();
    expect(cache.get()).toEqual({ point: at(100) });
    expect(pickSync).toHaveBeenCalledTimes(1);
    expect(pickAsync).not.toHaveBeenCalled();
  });

  it("serves a burst from the cache with one async refresh in flight", () => {
    const { cache, pickSync, pickAsync, advance } = setup();
    cache.get();
    for (let i = 0; i < 10; i++) {
      advance(5);
      expect(cache.get().point).toEqual(at(100));
    }
    expect(pickSync).toHaveBeenCalledTimes(1);
    expect(pickAsync).toHaveBeenCalledTimes(1);
  });

  it("adopts the async result and starts the next refresh", async () => {
    const { cache, pickAsync, advance, resolveAll } = setup();
    cache.get();
    advance(5);
    cache.get();
    await resolveAll(at(80));
    advance(5);
    expect(cache.get().point).toEqual(at(80));
    expect(pickAsync).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the cache while a refresh outlives the age limit", () => {
    const { cache, pickSync, advance } = setup();
    cache.get();
    advance(5);
    cache.get();
    advance(TERRAIN_SAMPLE_MAX_AGE_MS);
    expect(cache.get().point).toEqual(at(100));
    expect(pickSync).toHaveBeenCalledTimes(1);
  });

  it("re-samples synchronously after the age limit with no refresh in flight", async () => {
    const { cache, pickSync, advance, resolveAll } = setup();
    cache.get();
    advance(5);
    cache.get();
    await resolveAll(at(80));
    pickSync.mockReturnValue(at(30));
    advance(TERRAIN_SAMPLE_MAX_AGE_MS + 1);
    expect(cache.get().point).toEqual(at(30));
    expect(pickSync).toHaveBeenCalledTimes(2);
  });

  it("serves a point measured before the camera zoomed as it was measured", async () => {
    const { cache, pickSync, advance, zoomCamera, resolveAll } = setup();
    cache.get();
    zoomCamera();
    advance(5);
    expect(cache.get()).toEqual({ point: at(100) });
    // The readback was requested after the zoom; another zoom follows
    // before it lands.
    zoomCamera();
    await resolveAll(at(80));
    advance(5);
    expect(cache.get()).toEqual({ point: at(80) });
    expect(pickSync).toHaveBeenCalledTimes(1);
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
    pickSync.mockReturnValue(at(70));
    expect(cache.get()).toEqual({ point: at(70) });
    expect(pickSync).toHaveBeenCalledTimes(2);
    // A readback requested before the turn lands later; the next read
    // measures again instead of serving it.
    await resolveAll(at(80));
    advance(5);
    pickSync.mockReturnValue(at(65));
    expect(cache.get()).toEqual({ point: at(65) });
  });

  it("recovers from a failed refresh", async () => {
    let now = 0;
    const pickSync = vi.fn((): WorldPoint | null => at(100));
    const pickAsync = vi.fn(() => Promise.reject(new Error("disposed")));
    const cache = new TerrainSampleCache(
      pickSync,
      pickAsync,
      () => 0,
      () => "none",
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
    expect(cameraMoveBetween(from, from.clone())).toBe("none");
  });

  it("tells a move along the view direction, either way, as a zoom", () => {
    for (const step of [-500, 0.001, 2000]) {
      const to = pose(
        new Vector3(1000, 2000, 3000).addScaledVector(forward, step),
        looking,
      );
      expect(cameraMoveBetween(from, to)).toBe("zoom");
    }
  });

  it("tells a turn or a sideways move from a zoom", () => {
    const turned = new Quaternion()
      .setFromAxisAngle(new Vector3(0, 1, 0), 1e-4)
      .multiply(looking);
    expect(
      cameraMoveBetween(from, pose(new Vector3(1000, 2000, 3000), turned)),
    ).toBe("other");
    const sideways = new Vector3(1000, 2000, 3000)
      .addScaledVector(forward, 500)
      .add(new Vector3(0.01, 0, 0));
    expect(cameraMoveBetween(from, pose(sideways, looking))).toBe("other");
  });
});
