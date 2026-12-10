import { beforeAll, describe, expect, it, vi } from "vitest";

import { UnknownTypeError } from "./core/errors";
import {
  MotionDesc,
  type MotionConfig,
  type MotionSource,
  type MotionUpdate,
} from "./core/MotionDesc";
import { MotionDescRegistry } from "./core/MotionDescRegistry";
import type { ViewContext } from "./core/ViewContext";
import { LayersManager } from "./layersManager";
import { initTestEngine } from "./test-utils/engine";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

const { default: ThreeView } = await import("./index");
type View = InstanceType<typeof ThreeView>;

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

type Config = MotionConfig & { orbit?: { period?: number } };
type Update = MotionUpdate & { orbit?: { period?: number } };

const updates = vi.fn();

class OrbitMotionDesc extends MotionDesc<Config, Update> {
  period: number;
  constructor(view: View, ctx: ViewContext, config: Config) {
    super(view, ctx, config);
    this.period = config.orbit?.period ?? 1;
  }
  update(time: number): void {
    updates(this.id, time);
  }
  override onUpdateConfig(u: Update): void {
    super.onUpdateConfig(u);
    if (u.orbit?.period !== undefined) this.period = u.orbit.period;
  }
  protected createSource(): MotionSource | undefined {
    return undefined;
  }
  protected disposeSource(): void {}
}

/** A view past `init()` with only the state `addMotion` reads. */
const createView = () => {
  const view = Object.create(ThreeView.prototype) as View;
  const ctx = {
    _getMeshes: function* () {},
  } as unknown as ViewContext;
  const motion = new MotionDescRegistry(view, ctx);
  motion.register("orbit", OrbitMotionDesc);
  Object.assign(view, {
    events: {},
    onceEvents: {},
    registries: { motion },
    layersManager: new LayersManager(),
    _disposed: false,
    forceUpdate: () => undefined,
  });
  return view;
};

describe("ThreeView.addMotion", () => {
  it("adds a registered motion, lists it and runs its update before each frame until deleted", () => {
    const view = createView();
    const a = view.addMotion<OrbitMotionDesc>({ orbit: { period: 2 } });
    const b = view.addMotion({ orbit: {} });
    expect(Array.from(view.motions)).toEqual([a, b]);
    expect(a.ref.period).toBe(2);

    view.emit("preRender", 16);
    expect(updates).toHaveBeenCalledWith(a.id, 16);
    expect(updates).toHaveBeenCalledWith(b.id, 16);

    a.delete();
    updates.mockClear();
    view.emit("preRender", 32);
    expect(updates).not.toHaveBeenCalledWith(a.id, 32);
    expect(Array.from(view.motions)).toEqual([b]);
  });

  it("merges an update into the motion's config", () => {
    const view = createView();
    const handle = view.addMotion<OrbitMotionDesc>({ orbit: { period: 2 } });
    handle.update({ visible: false });
    expect(handle.ref.period).toBe(2);
    expect(handle.visible).toBe(false);
    handle.update({ orbit: { period: 5 } });
    expect(handle.ref.period).toBe(5);
  });

  it("throws for a motion type no one registered", () => {
    const view = createView();
    expect(() => view.addMotion({ unknown: {} } as never)).toThrow(
      UnknownTypeError,
    );
  });

  it("throws on register before init, like the other descriptors", () => {
    const view = Object.create(ThreeView.prototype) as View;
    expect(() => view.registerMotion("orbit", OrbitMotionDesc)).toThrow();
  });
});
