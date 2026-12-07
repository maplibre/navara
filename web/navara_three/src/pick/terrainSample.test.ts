import { Matrix4, Quaternion, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";

import {
  cameraLeftViewRay,
  onViewRay,
  TERRAIN_SAMPLE_MAX_AGE_MS,
  TerrainSampleCache,
  type WorldPoint,
} from "./terrainSample";

/** One pixel of a 720 px tall canvas with a 50 degree field of view. */
const PIXEL = (50 * Math.PI) / 180 / 720;

/** The point `d` meters ahead of a camera at the origin looking down -Z. */
const ahead = (d: number): WorldPoint => [0, 0, -d];

function expectNear(point: WorldPoint | null, expected: WorldPoint) {
  const distance = point
    ? new Vector3(...point).distanceTo(new Vector3(...expected))
    : Infinity;
  expect(distance).toBeLessThan(1e-9);
}

function setup() {
  let now = 0;
  // At the origin, looking down -Z.
  const camera = new Matrix4();
  const pending: ((p: WorldPoint | null) => void)[] = [];
  const pickSync = vi.fn((): WorldPoint | null => ahead(100));
  const pickAsync = vi.fn(
    () => new Promise<WorldPoint | null>((resolve) => pending.push(resolve)),
  );
  const cache = new TerrainSampleCache(
    pickSync,
    pickAsync,
    () => camera,
    () => now,
  );
  /** Moves the camera by `m`, given in its own frame. */
  const move = (m: Matrix4) => camera.multiply(m);
  return {
    cache,
    pickSync,
    pickAsync,
    /** The point `d` meters ahead of the camera now. */
    inView: (d: number): WorldPoint =>
      new Vector3(0, 0, -d).applyMatrix4(camera).toArray(),
    advance: (ms: number) => {
      now += ms;
    },
    /** Moves the camera `d` meters along its view direction. */
    zoom: (d: number) => move(new Matrix4().makeTranslation(0, 0, -d)),
    /** Turns the camera in place by `angle` radians about its up axis. */
    turn: (angle: number) => move(new Matrix4().makeRotationY(angle)),
    /**
     * Turns the camera by `angle` radians about the point `d` meters ahead,
     * which stays in the center of the view: about its right axis (a tilt)
     * or its up axis (a rotation).
     */
    orbit: (angle: number, d: number, axis: "right" | "up") =>
      move(
        new Matrix4()
          .makeTranslation(0, 0, -d)
          .multiply(
            axis === "right"
              ? new Matrix4().makeRotationX(angle)
              : new Matrix4().makeRotationY(angle),
          )
          .multiply(new Matrix4().makeTranslation(0, 0, d)),
      ),
    resolveAll: async (p: WorldPoint | null) => {
      for (const r of pending.splice(0)) r(p);
      await Promise.resolve();
    },
  };
}

describe("TerrainSampleCache", () => {
  it("samples synchronously on the first read", () => {
    const { cache, pickSync, pickAsync } = setup();
    expect(cache.get()).toEqual({ point: ahead(100) });
    expect(pickSync).toHaveBeenCalledTimes(1);
    expect(pickAsync).not.toHaveBeenCalled();
  });

  it("serves a burst from the cache with one async refresh in flight", () => {
    const { cache, pickSync, pickAsync, advance } = setup();
    cache.get();
    for (let i = 0; i < 10; i++) {
      advance(5);
      expect(cache.get().point).toEqual(ahead(100));
    }
    expect(pickSync).toHaveBeenCalledTimes(1);
    expect(pickAsync).toHaveBeenCalledTimes(1);
  });

  it("adopts the async result and starts the next refresh", async () => {
    const { cache, pickAsync, advance, resolveAll } = setup();
    cache.get();
    advance(5);
    cache.get();
    await resolveAll(ahead(80));
    advance(5);
    expect(cache.get().point).toEqual(ahead(80));
    expect(pickAsync).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the cache while a refresh outlives the age limit", () => {
    const { cache, pickSync, advance } = setup();
    cache.get();
    advance(5);
    cache.get();
    advance(TERRAIN_SAMPLE_MAX_AGE_MS);
    expect(cache.get().point).toEqual(ahead(100));
    expect(pickSync).toHaveBeenCalledTimes(1);
  });

  it("re-samples synchronously after the age limit with no refresh in flight", async () => {
    const { cache, pickSync, advance, resolveAll } = setup();
    cache.get();
    advance(5);
    cache.get();
    await resolveAll(ahead(80));
    pickSync.mockReturnValue(ahead(30));
    advance(TERRAIN_SAMPLE_MAX_AGE_MS + 1);
    expect(cache.get().point).toEqual(ahead(30));
    expect(pickSync).toHaveBeenCalledTimes(2);
  });

  it("serves the point measured on the view ray at its view depth", async () => {
    const { cache, pickSync, advance, zoom, turn, resolveAll } = setup();
    // The texel nearest the center lies half a pixel off it.
    const texel = Math.tan(0.5 * PIXEL) * 100;
    pickSync.mockReturnValue([texel, -texel, -100]);
    expect(cache.get()).toEqual({ point: ahead(100) });
    advance(5);
    // A readback started here lands after the camera moved on.
    cache.get();
    turn(0.1);
    await resolveAll([texel, texel, -90]);
    turn(-0.1);
    advance(5);
    expect(cache.get()).toEqual({ point: ahead(90) });
    zoom(20);
    advance(5);
    expect(cache.get()).toEqual({ point: ahead(90) });
    expect(pickSync).toHaveBeenCalledTimes(1);
  });

  it("serves a point measured before the camera zoomed as it was measured", async () => {
    const { cache, pickSync, advance, zoom, resolveAll } = setup();
    cache.get();
    zoom(20);
    advance(5);
    expect(cache.get()).toEqual({ point: ahead(100) });
    zoom(20);
    await resolveAll(ahead(90));
    advance(5);
    expect(cache.get()).toEqual({ point: ahead(90) });
    expect(pickSync).toHaveBeenCalledTimes(1);
  });

  it("measures again, blocking, once the camera turned or passed the point", async () => {
    const { cache, pickSync, advance, turn, zoom, resolveAll, inView } =
      setup();
    cache.get();
    advance(5);
    // A refresh requested before the turn lands after it.
    cache.get();
    turn(0.01 * PIXEL);
    advance(5);
    pickSync.mockImplementation(() => inView(70));
    expectNear(cache.get().point, inView(70));
    expect(pickSync).toHaveBeenCalledTimes(2);
    await resolveAll(ahead(100));
    advance(5);
    pickSync.mockImplementation(() => inView(65));
    expectNear(cache.get().point, inView(65));
    expect(pickSync).toHaveBeenCalledTimes(3);
    zoom(66);
    advance(5);
    cache.get();
    expect(pickSync).toHaveBeenCalledTimes(4);
  });

  it("blocks once after a tilt or a rotation, then serves the zoom moves that follow from the cache", async () => {
    for (const axis of ["right", "up"] as const) {
      const { cache, pickSync, advance, orbit, zoom, resolveAll, inView } =
        setup();
      pickSync.mockImplementation(() => inView(100));
      cache.get();
      // Tilt and rotation moves carry no sample.
      for (let move = 0; move < 40; move++) {
        orbit(0.01, 100, axis);
        advance(16);
      }
      for (let move = 0; move < 40; move++) {
        cache.get();
        zoom(1);
        advance(16);
        // Readbacks land a frame later, of the point still in the center.
        if (move % 2 === 1) await resolveAll(inView(99 - move));
      }
      expect({ axis, readbacks: pickSync.mock.calls.length }).toEqual({
        axis,
        readbacks: 2,
      });
    }
  });

  it("measures again a sample that hit nothing once the camera turned", () => {
    const { cache, pickSync, advance, zoom, turn } = setup();
    pickSync.mockReturnValue(null);
    cache.get();
    zoom(20);
    advance(5);
    cache.get();
    expect(pickSync).toHaveBeenCalledTimes(1);
    turn(0.1 * PIXEL);
    advance(5);
    cache.get();
    expect(pickSync).toHaveBeenCalledTimes(2);
  });

  it("recovers from a failed refresh", async () => {
    let now = 0;
    const pickSync = vi.fn((): WorldPoint | null => ahead(100));
    const pickAsync = vi.fn(() => Promise.reject(new Error("disposed")));
    const camera = new Matrix4();
    const cache = new TerrainSampleCache(
      pickSync,
      pickAsync,
      () => camera,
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

describe("onViewRay", () => {
  const looking = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.7);
  const position = new Vector3(1000, 2000, 3000);
  const camera = new Matrix4().compose(position, looking, new Vector3(1, 1, 1));
  const forward = new Vector3(0, 0, -1).applyQuaternion(looking);
  const right = new Vector3(1, 0, 0).applyQuaternion(looking);

  it("moves a point onto the view ray at its distance along the ray", () => {
    const point = position
      .clone()
      .addScaledVector(forward, 500)
      .addScaledVector(right, 0.3);
    const expected = position.clone().addScaledVector(forward, 500);
    expectNear(onViewRay(point.toArray(), camera), expected.toArray());
  });

  it("drops a point behind the camera", () => {
    const point = position.clone().addScaledVector(forward, -5);
    expect(onViewRay(point.toArray(), camera)).toBeNull();
  });
});

describe("cameraLeftViewRay", () => {
  const pose = (position: Vector3, quaternion = new Quaternion()) =>
    new Matrix4().compose(position, quaternion, new Vector3(1, 1, 1));
  const looking = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.7);
  const from = pose(new Vector3(1000, 2000, 3000), looking);
  // The camera looks down its -Z axis.
  const forward = new Vector3(0, 0, -1).applyQuaternion(looking);

  it("keeps a camera that did not move or moved along its view direction", () => {
    expect(cameraLeftViewRay(from, from.clone())).toBe(false);
    for (const step of [-500, 0.001, 2000]) {
      const to = pose(
        new Vector3(1000, 2000, 3000).addScaledVector(forward, step),
        looking,
      );
      expect(cameraLeftViewRay(from, to)).toBe(false);
    }
  });

  it("tells a turn or a sideways move", () => {
    const turned = new Quaternion()
      .setFromAxisAngle(new Vector3(0, 1, 0), 1e-4)
      .multiply(looking);
    expect(
      cameraLeftViewRay(from, pose(new Vector3(1000, 2000, 3000), turned)),
    ).toBe(true);
    const sideways = new Vector3(1000, 2000, 3000)
      .addScaledVector(forward, 500)
      .add(new Vector3(0.001, 0, 0));
    expect(cameraLeftViewRay(from, pose(sideways, looking))).toBe(true);
    // Rounding off the ray is not a move.
    const rounding = new Vector3(1000, 2000, 3000)
      .addScaledVector(forward, 5000)
      .add(new Vector3(0.00001, 0, 0));
    expect(cameraLeftViewRay(from, pose(rounding, looking))).toBe(false);
  });
});
