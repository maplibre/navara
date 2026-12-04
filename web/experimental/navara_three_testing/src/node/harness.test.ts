/* eslint-disable @typescript-eslint/no-explicit-any */
// Faults planted by hand in harness.ts, each caught here: settle reporting
// the idle seen at the nudged pose without waiting at the base pose again;
// waitIdle ignoring the idle flag of a view that is already idle; register
// taking only the effects added after it (an effect the page added before is
// neither found nor frozen); register reading only `view.effects`, or only
// the view's internal list, or the internal list before `view.effects`, or
// throwing on a view that has neither yet; trackGlResources not passed on to
// the probe.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installBench, type BenchApi } from "./harness.js";

describe("register", () => {
  afterEach(() => {
    delete (globalThis as any).__navaraBench;
  });

  /** A clouds effect whose drift velocities record what they are set to. */
  const clouds = () => {
    const v = () => ({ set: vi.fn() });
    const rawEffect = {
      localWeatherVelocity: v(),
      shapeVelocity: v(),
      shapeDetailVelocity: v(),
    };
    return { ref: { getKey: () => "clouds", raw: { rawEffect } }, rawEffect };
  };

  it("takes the effects the view held before it was registered", () => {
    installBench({ freezeClouds: true });
    const bench: BenchApi = (globalThis as any).__navaraBench;
    const before = clouds();
    const view = {
      addEffect: (desc: Record<string, unknown>) => ({
        ref: { getKey: () => Object.keys(desc)[0], raw: {} },
      }),
      effects: [before],
    };
    bench.register(view);
    expect(before.rawEffect.localWeatherVelocity.set).toHaveBeenCalledWith(
      0,
      0,
    );
    expect(
      bench.applyEffectConfig("clouds", { coverage: 1 }, ["coverage"]),
    ).toMatchObject({ found: true });
    expect(before.ref.raw).toMatchObject({ coverage: 1 });
    (view.addEffect as (d: unknown) => unknown)({ fog: {} });
    expect(bench.effects.map((e) => Object.keys(e.desc))).toEqual([
      ["clouds"],
      ["fog"],
    ]);
  });

  it("takes only what ThreeView.effects lists when the view also has an internal list", () => {
    installBench({});
    const bench: BenchApi = (globalThis as any).__navaraBench;
    const mrt = { ref: { getKey: () => "mrt", raw: {} } };
    const before = clouds();
    bench.register({
      addEffect: () => undefined,
      effects: [before],
      viewContext: {
        *_getEffects() {
          yield mrt;
          yield before;
        },
      },
    });
    expect(bench.effects.map((e) => e.h)).toEqual([before]);
  });

  it("takes them from the view's internal list on a build without ThreeView.effects", () => {
    installBench({ freezeClouds: true });
    const bench: BenchApi = (globalThis as any).__navaraBench;
    // That list starts with the view's own render passes.
    const mrt = { ref: { getKey: () => "mrt", raw: {} } };
    const before = clouds();
    bench.register({
      addEffect: () => undefined,
      viewContext: {
        *_getEffects() {
          yield mrt;
          yield before;
        },
      },
    });
    expect(before.rawEffect.localWeatherVelocity.set).toHaveBeenCalledWith(
      0,
      0,
    );
    expect(
      bench.applyEffectConfig("clouds", { coverage: 1 }, ["coverage"]),
    ).toMatchObject({ found: true });
    expect(before.ref.raw).toMatchObject({ coverage: 1 });
  });

  /**
   * The Vite plugin registers the view from `init()`, before the view
   * context exists; a build without ThreeView.effects then has neither list.
   */
  it("registers a view that has no effect list yet and tracks the effects added after", () => {
    installBench({});
    const bench: BenchApi = (globalThis as any).__navaraBench;
    const view = {
      addEffect: (desc: Record<string, unknown>) => ({
        ref: { getKey: () => Object.keys(desc)[0], raw: {} },
      }),
    };
    bench.register(view);
    (view.addEffect as (d: unknown) => unknown)({ mrt: {} });
    expect(bench.effects.map((e) => Object.keys(e.desc))).toEqual([["mrt"]]);
  });

  it("passes trackGlResources on to the probe", () => {
    installBench({});
    expect((globalThis as any).__navaraBench.trackGlResources).toBe(false);
    installBench({ trackGlResources: true });
    expect((globalThis as any).__navaraBench.trackGlResources).toBe(true);
  });
});

describe("applyEffectConfig", () => {
  let bench: BenchApi;
  beforeEach(() => {
    installBench({});
    bench = (globalThis as any).__navaraBench;
  });

  it("restores every swept key before assigning the next config", () => {
    const raw: Record<string, unknown> = { steps: 64, quality: "high" };
    bench.effects.push({ desc: { fog: {} }, h: { ref: { raw } } });
    const keys = ["steps", "quality", "jitter"];
    bench.applyEffectConfig("fog", { steps: 8, jitter: "temporal" }, keys);
    expect(raw).toEqual({ steps: 8, quality: "high", jitter: "temporal" });
    bench.applyEffectConfig("fog", { quality: "low" }, keys);
    expect(raw).toEqual({ steps: 64, quality: "low" });
  });

  it("reports keys a setter keeps from restoring", () => {
    let preset = "high";
    let steps = 64;
    const raw = {
      get preset() {
        return preset;
      },
      set preset(v: string) {
        preset = v;
        steps = v === "low" ? 8 : 64;
      },
      get steps() {
        return steps;
      },
      set steps(v: number) {
        steps = v;
        preset = "custom";
      },
    };
    bench.effects.push({ desc: { fog: {} }, h: { ref: { raw } } });
    const keys = ["preset", "steps"];
    bench.applyEffectConfig("fog", { steps: 16 }, keys);
    expect(bench.applyEffectConfig("fog", {}, keys).unrestored).toEqual([
      "preset",
    ]);
  });

  it("skips write-only keys and reports them as unreadable", () => {
    let preset: string | undefined;
    const raw = {
      set preset(v: string) {
        if (v === undefined) throw new Error("no preset");
        preset = v;
      },
    };
    bench.effects.push({ desc: { fog: {} }, h: { ref: { raw } } });
    bench.applyEffectConfig("fog", { preset: "low" }, ["preset"]);
    expect(bench.applyEffectConfig("fog", {}, ["preset"])).toEqual({
      found: true,
      unreadable: ["preset"],
      unrestored: [],
    });
    expect(preset).toBe("low");
  });

  it("finds no effect without the desc key", () => {
    expect(bench.applyEffectConfig("clouds", {}, [])).toEqual({
      found: false,
      unreadable: [],
      unrestored: [],
    });
  });
});

/**
 * A view that goes idle 100 ms after a camera move, except at the poses
 * `idleAt` rejects, where it never does.
 */
function fakeView(idleAt: (c: { height: number }) => boolean) {
  const handlers = new Set<() => void>();
  let idle = false;
  let camera = { lng: 0, lat: 0, height: 1000, heading: 0, pitch: -30 };
  return {
    on: (e: string, h: () => void) => e === "idle" && handlers.add(h),
    off: (_: string, h: () => void) => handlers.delete(h),
    getCamera: () => camera,
    setCamera(c: typeof camera) {
      camera = c;
      idle = false;
      if (!idleAt(c)) return;
      setTimeout(() => {
        idle = true;
        for (const h of handlers) h();
      }, 100);
    },
    get _isIdle() {
      return idle;
    },
  };
}

describe("settle and waitIdle", () => {
  let bench: BenchApi;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) =>
      setTimeout(cb, 16),
    );
    installBench({});
    bench = (globalThis as any).__navaraBench;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const pose = { lng: 0, lat: 0, height: 1000, heading: 0, pitch: -30 };
  const settle = async () => {
    const p = bench.settle({ pose, minMs: 0, maxMs: 4000, hideUi: false });
    await vi.advanceTimersByTimeAsync(60000);
    return p;
  };

  it("is idle when the view goes idle back at the pose", async () => {
    bench.views.push(fakeView(() => true));
    expect((await settle()).idle).toBe(true);
  });

  it("is not idle when only the nudged pose went idle", async () => {
    bench.views.push(fakeView((c) => c.height !== pose.height));
    expect((await settle()).idle).toBe(false);
  });

  it("returns at once for a view that is already idle", async () => {
    const view = fakeView(() => true);
    view.setCamera(pose);
    await vi.advanceTimersByTimeAsync(200);
    bench.views.push(view);
    const p = bench.waitIdle(30000);
    await vi.advanceTimersByTimeAsync(100);
    expect(await p).toBe(true);
  });
});
