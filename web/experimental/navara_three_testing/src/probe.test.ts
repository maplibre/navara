// Faults planted by hand in probe.ts, each caught here: state() reporting
// `unknown` whatever the engine says, or passing an unreported value through;
// render() restoring the flag per call (overlapping calls leave continuous
// rendering on); cube faces looked up under their face target;
// texStorage3D ignoring mips; bufferData ignoring srcOffset or length;
// the GL calls wrapped although the harness did not ask (trackGlResources);
// waitIdle resolving before the page's own load settled, waiting for a load
// that failed (end) or that a clear made stale, or past its timeout.
// Equivalent, so not caught: recording a cube on every face upload instead
// of the first (faces are equal), so the code records each.
import { afterEach, describe, expect, it, vi } from "vitest";

import { createLoadSequence } from "./loadSequence.js";
import { exposeDebugProbe, waitIdle, type ProbeView } from "./probe.js";

/** A view whose engine reports `buildKind`, with no-op WebGL calls. */
function stubView(core: { buildKind?: () => unknown } | undefined) {
  const gl = new Proxy({ TEXTURE0: 0x84c0 } as Record<string, unknown>, {
    get: (t, k: string) => (k in t ? t[k] : () => null),
  });
  return {
    on: () => {},
    memoryStats: () => undefined,
    _isIdle: true,
    _core: core,
    _renderer: {
      info: { memory: { geometries: 0, textures: 0 } },
      getContext: () => gl,
    },
  } as ProbeView;
}

describe("exposeDebugProbe", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [{ buildKind: () => "release" }, "release"],
    [{ buildKind: () => "dev" }, "dev"],
    [{ buildKind: () => "fast" }, "unknown"],
    [{}, "unknown"],
    [undefined, "unknown"],
  ])("reports the engine's WASM build (%j)", (core, wasm) => {
    vi.stubGlobal("window", { addEventListener: () => {} });
    const probe = exposeDebugProbe(stubView(core), () => ({}), {});
    expect(probe.state().wasm).toBe(wasm);
  });
});

/** A view over a stub context whose resources are distinct objects. */
function glView() {
  const gl: Record<string, unknown> = {
    TEXTURE0: 0x84c0,
    RGBA8: 0x8058,
    createTexture: () => ({}),
    createBuffer: () => ({}),
  };
  const ctx = new Proxy(gl, {
    get: (t, k: string) => (k in t ? t[k] : () => null),
  });
  const flag = { animation: false };
  const view = {
    ...stubView({}),
    _renderFlag: flag,
    _renderer: {
      info: { memory: { geometries: 0, textures: 0 } },
      getContext: () => ctx,
    },
  } as ProbeView;
  return { view, gl: ctx as unknown as WebGL2RenderingContext, flag };
}

describe("probe render and gl()", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("leaves the WebGL context untouched unless the harness asks", () => {
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("__navaraBench", {
      register: () => {},
      trackGlResources: false,
    });
    const { view, gl } = glView();
    const createTexture = gl.createTexture;
    const probe = exposeDebugProbe(view, () => ({}), {});
    expect(gl.createTexture).toBe(createTexture);
    expect(() => probe.gl()).toThrow(/trackGlResources/);
  });

  it("turns continuous rendering off once overlapping render() calls end", async () => {
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) =>
      setTimeout(cb, 1),
    );
    const { view, flag } = glView();
    const probe = exposeDebugProbe(view, () => ({}), {});
    const a = probe.render(3);
    const b = probe.render(1);
    expect(flag.animation).toBe(true);
    await Promise.all([a, b]);
    expect(flag.animation).toBe(false);
  });

  it("counts a cube map once with its six faces, 3D mips and buffer ranges", () => {
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("__navaraBench", {
      register: () => {},
      trackGlResources: true,
    });
    const { view, gl } = glView();
    const probe = exposeDebugProbe(view, () => ({}), {});
    const cube = gl.createTexture();
    gl.bindTexture(0x8513, cube);
    for (let f = 0x8515; f <= 0x851a; f++) {
      gl.texImage2D(f, 0, 0x8058, 4, 4, 0, 0x1908, 0x1401, null);
    }
    const volume = gl.createTexture();
    gl.bindTexture(0x806f, volume);
    gl.texStorage3D(0x806f, 2, 0x8058, 4, 4, 4);
    const buffer = gl.createBuffer();
    gl.bindBuffer(0x8892, buffer);
    gl.bufferData(0x8892, new Float32Array(100), 0x88e4, 10, 20);
    const other = gl.createBuffer();
    gl.bindBuffer(0x8892, other);
    gl.bufferData(0x8892, new Float32Array(100), 0x88e4, 90);
    const res = probe.gl();
    expect(res.textures).toEqual([
      { kind: "cube RGBA8 4x4", count: 1, bytes: 6 * 64 },
      {
        kind: "RGBA8 4x4x4 mips:2",
        count: 1,
        bytes: Math.round(256 * (8 / 7)),
      },
    ]);
    expect(res.buffers).toEqual({ count: 2, bytes: 80 + 40 });
  });
});

describe("waitIdle with the page's loads", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** waitIdle on an engine that is idle throughout; `result()` once settled. */
  const start = (loads: ReturnType<typeof createLoadSequence>, ms = 5000) => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) =>
      setTimeout(cb, 16),
    );
    const view = { on: () => {}, memoryStats: () => undefined, _isIdle: true };
    let result: boolean | undefined;
    void waitIdle(view as ProbeView, ms, loads).then((r) => (result = r));
    return () => result;
  };

  it("waits for the page's own load before the engine's idle", async () => {
    const loads = createLoadSequence();
    const seq = loads.begin();
    const result = start(loads);
    await vi.advanceTimersByTimeAsync(1000);
    expect(result()).toBeUndefined();
    loads.settle(seq);
    await vi.advanceTimersByTimeAsync(200);
    expect(result()).toBe(true);
  });

  it("stops waiting when the load fails or a clear makes it stale", async () => {
    const failed = createLoadSequence();
    failed.end(failed.begin());
    const afterFailure = start(failed);
    await vi.advanceTimersByTimeAsync(200);
    expect(afterFailure()).toBe(true);

    const cleared = createLoadSequence();
    cleared.begin();
    cleared.invalidate();
    const afterClear = start(cleared);
    await vi.advanceTimersByTimeAsync(200);
    expect(afterClear()).toBe(true);
  });

  it("is false when the page's load never ends", async () => {
    const loads = createLoadSequence();
    loads.begin();
    const result = start(loads, 1000);
    await vi.advanceTimersByTimeAsync(1500);
    expect(result()).toBe(false);
  });
});
