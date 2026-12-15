import { Pass as PostProcessingPass } from "postprocessing";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { LightHandle, type EffectHandle } from "./core/BaseHandle";
import { EffectDesc, type EffectConfig } from "./core/EffectDesc";
import { EffectDescRegistry } from "./core/EffectDescRegistry";
import { LightDesc } from "./core/LightDesc";
import type { ViewContext } from "./core/ViewContext";
import { LayersManager } from "./layersManager";
import { initTestEngine } from "./test-utils/engine";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

const { default: ThreeView } = await import("./index");
type View = InstanceType<typeof ThreeView>;

/** The view's state and steps these tests reach, private in `ThreeView`. */
type ViewInternals = {
  layersManager: LayersManager;
  initializeRenderPass(): void;
};

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

type TestInstance = { raw: PostProcessingPass; visible: boolean };

/** An effect whose pass, named `key`, draws nothing. */
const effectClass = (key: string) =>
  class extends EffectDesc<EffectConfig, object, TestInstance> {
    static key = key;

    createPass(): TestInstance {
      return { raw: new PostProcessingPass(key), visible: true };
    }
  };

class TestLightDesc extends LightDesc {
  createLight(): never {
    throw new Error("never created");
  }
}

const RENDER_PASSES = ["skyEnvMap", "mrt", "heatmap", "transparent", "final"];

/**
 * A view past the step of `init()` that adds its own render passes, with
 * only the state `addEffect` reads and effect types `a`, `b` and `c`. The
 * render passes are stand-ins registered under the built-in keys; `passes`
 * holds the name of every pass in the composer.
 */
const createView = () => {
  const view = Object.create(ThreeView.prototype) as View;
  const composer = new Map<string, PostProcessingPass>();
  const ctx = {
    getPass: (name: string) => composer.get(name),
    addPass: (name: string, pass: PostProcessingPass) => {
      composer.set(name, pass);
    },
    removePass: (name: string) => {
      composer.delete(name);
    },
  } as unknown as ViewContext;
  const effects = new EffectDescRegistry(view, ctx);
  for (const key of [...RENDER_PASSES, "a", "b", "c"]) {
    effects.register(key, effectClass(key));
  }
  const internals = view as unknown as ViewInternals;
  Object.assign(view, {
    registries: { effect: effects },
    layersManager: new LayersManager(),
    _assertGBufferCapacity: () => undefined,
    _syncGBuffers: () => undefined,
    _disposed: false,
    forceUpdate: () => undefined,
  });
  internals.initializeRenderPass();
  const passes = () => Array.from(composer.values(), (pass) => pass.name);
  return { view, ctx, internals, passes };
};

const keysOf = (effects: Iterable<EffectHandle>) =>
  Array.from(effects, (handle) => handle.ref.getKey());

describe("ThreeView.effects", () => {
  it("lists the effects in the order they were added, as the handles addEffect returned", () => {
    const { view } = createView();
    const a = view.addEffect({ a: {} });
    const c = view.addEffect({ c: {} });
    const b = view.addEffect({ b: {} });

    expect(Array.from(view.effects)).toEqual([a, c, b]);
  });

  it("lists effects added before and after the first read", () => {
    const { view } = createView();
    view.addEffect({ a: {} });
    expect(keysOf(view.effects)).toEqual(["a"]);

    view.addEffect({ b: {} });
    expect(keysOf(view.effects)).toEqual(["a", "b"]);
  });

  it("no longer lists an effect once it is deleted", () => {
    const { view } = createView();
    const a = view.addEffect({ a: {} });
    const b = view.addEffect({ b: {} });
    view.addEffect({ c: {} });
    expect(keysOf(view.effects)).toEqual(["a", "b", "c"]);

    a.delete();
    expect(keysOf(view.effects)).toEqual(["b", "c"]);

    expect(view.deleteEffectById(b.id)).toBe(true);
    expect(keysOf(view.effects)).toEqual(["c"]);
  });

  it("leaves out the view's own render passes, so deleting every listed effect keeps them drawing", () => {
    const { view, internals, passes } = createView();
    view.addEffect({ a: {} });
    view.addEffect({ b: {} });
    expect(keysOf(view.effects)).toEqual(["a", "b"]);

    for (const effect of view.effects) effect.delete();

    expect(keysOf(view.effects)).toEqual([]);
    expect(keysOf(internals.layersManager.getEffectDescs())).toEqual(
      RENDER_PASSES,
    );
    expect(passes()).toEqual(RENDER_PASSES);
  });

  it("lists an effect the app adds with the key of one of the view's render passes", () => {
    const { view } = createView();
    const final = view.addEffect({ final: {} });

    expect(Array.from(view.effects)).toEqual([final]);
  });

  it("lists no light the view holds", () => {
    const { view, ctx, internals } = createView();
    view.addEffect({ a: {} });
    // Lights are stored with the effects.
    internals.layersManager.add(
      new LightHandle(new TestLightDesc(view, ctx, {})),
    );
    view.addEffect({ b: {} });

    expect(keysOf(view.effects)).toEqual(["a", "b"]);
  });
});
