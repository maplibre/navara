import { beforeAll, describe, expect, it, vi } from "vitest";

import { EffectHandle, MeshHandle, MotionHandle } from "./core/BaseHandle";
import type { EffectDesc } from "./core/EffectDesc";
import type { MeshDesc } from "./core/MeshDesc";
import {
  MotionDesc,
  type MotionBinding,
  type MotionSource,
} from "./core/MotionDesc";
import type { ViewContext } from "./core/ViewContext";
import { initTestEngine } from "./test-utils/engine";

import type ThreeView from "./index";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

const { LayersManager } = await import("./layersManager");

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

class FakeTarget {
  readonly id: string;
  destroyed = false;
  readonly bindings: (MotionBinding | undefined)[] = [];
  constructor(id: string) {
    this.id = id;
  }
  bindMotion(binding: MotionBinding | undefined): void {
    this.bindings.push(binding);
  }
  onDestroy(): void {
    this.destroyed = true;
  }
}

class OneObjectMotion extends MotionDesc {
  protected createSource(): MotionSource {
    return {
      shader: { vertex: "", uniforms: {}, defines: {}, cacheKey: "" },
      objects: Int32Array.of(0),
      object: () => ({ id: 0, properties: {} }),
    };
  }
  protected disposeSource(): void {}
}

describe("LayersManager.handlesToDispose", () => {
  it("deletes newest first, and a motion after the meshes it moves", () => {
    const manager = new LayersManager();
    const meshes: MeshHandle[] = [];
    const ctx = {
      _getMeshes: function* () {
        yield* meshes;
      },
    } as unknown as ViewContext;

    const effectDesc = (id: string) =>
      ({ id, onDestroy: () => undefined }) as unknown as EffectDesc;
    const pass = new EffectHandle(effectDesc("pass"));
    const target = new FakeTarget("cars");
    const mesh = new MeshHandle(target as unknown as MeshDesc);
    meshes.push(mesh);
    const motion = new MotionHandle(
      new OneObjectMotion({} as ThreeView, ctx, { targets: [mesh] }),
    );
    motion.ref.onCreate();
    const effect = new EffectHandle(effectDesc("bloom"));
    for (const handle of [pass, mesh, motion, effect]) manager.add(handle);

    const order = manager.handlesToDispose();
    expect(order.map((h) => h.id)).toEqual([
      "bloom",
      "cars",
      "pass",
      motion.id,
    ]);

    for (const handle of order) handle.delete();
    // Bound once; never handed back its own instances while being deleted.
    expect(target.bindings).toHaveLength(1);
    expect(target.destroyed).toBe(true);
  });
});
