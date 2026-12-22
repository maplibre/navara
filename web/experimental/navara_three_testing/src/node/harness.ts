// reference: none, drives the bench inside the page; it computes no expected value.
/* eslint-disable @typescript-eslint/no-explicit-any -- the view and effects are the engine's, whose types an oracle module cannot import */
// Runs inside the page. Playwright serializes `installBench` by its source,
// so it must not reference anything outside its own body.

export type BenchInitOptions = {
  /**
   * Stops cloud drift from the first frame of every cloud effect, so each
   * capture sees the same cloud field regardless of load timing.
   */
  freezeClouds?: boolean;
  /** Counts every WebGL call, and times the ones that sync with the GPU. */
  countGl?: boolean;
  /**
   * Lets a probe the page exposes track its WebGL textures and buffers
   * (`probe.gl()`); without it the probe leaves the context untouched.
   */
  trackGlResources?: boolean;
};

export type Pose = {
  lng: number;
  lat: number;
  height: number;
  heading: number;
  pitch: number;
  roll?: number;
};

export type SettleOptions = {
  pose?: Pose;
  /** Keep jiggling at least this long, even when idle. */
  minMs?: number;
  maxMs?: number;
  /** Freeze cloud drift again once the pose is set. */
  freeze?: boolean;
  /** Hide everything but the canvas. */
  hideUi?: boolean;
};

export type PickPoint = {
  gx: number;
  gy: number;
  terrain?: [number, number, number] | null;
  depth?: [number, number, number] | null;
};

/** Timer-query GPU time per frame, and the rAF interval of the same frames. */
export type GpuFrameTime = {
  n: number;
  gpuP50: number;
  gpuP90: number;
  frameP50: number;
  frameP95: number;
  frameMean: number;
  /** Mean CPU time of the view's render call. */
  renderMs: number;
  reversed: boolean;
};

/**
 * Frames rendered with a 1 px readback after each, so the GPU finishes every
 * frame before the next starts. `span` runs from the view's preRender to the
 * end of the readback (CPU submit + GPU execution); `interval` is between
 * successive readbacks (the whole frame, browser overhead included).
 */
export type SyncFrameTime = {
  n: number;
  spanP50: number;
  spanP90: number;
  intervalP50: number;
  intervalP90: number;
  reversed: boolean;
};

/** The in-page API of `globalThis.__navaraBench`. */
export type BenchApi = {
  views: any[];
  /**
   * The effects the page and its plugins added to each registered view:
   * those added before the view was registered (desc `{ [key]: {} }`, as
   * their desc is not kept) and those added after. The view's own render
   * passes may be listed too, as the Vite plugin registers the view before
   * `init()` adds them.
   */
  effects: { desc: any; h: any }[];
  /** {@link BenchInitOptions.trackGlResources}, read by the probe. */
  trackGlResources: boolean;
  gl: { counts: Record<string, number>; ms: Record<string, number> };
  register(view: unknown): void;
  view(): any;
  waitIdle(timeoutMs: number): Promise<boolean>;
  /** Whether the view went idle at the pose. */
  goTo(pose: Pose | undefined): Promise<boolean>;
  settle(o: SettleOptions): Promise<{ settledMs: number; idle: boolean }>;
  freezeClouds(): void;
  hideUi(): void;
  setAnimation(on: boolean): void;
  env(): {
    reversed: boolean;
    logarithmic: boolean;
    memory: any;
    info: Record<string, number>;
    renderer: string;
  };
  pickGrid(o: {
    cols: number;
    rows: number;
    kinds: ("terrain" | "depth")[];
  }): PickPoint[];
  gpuFrameTime(o: {
    frames: number;
    warmup: number;
  }): Promise<GpuFrameTime | { error: string }>;
  syncFrameTime(o: { frames: number; warmup: number }): Promise<SyncFrameTime>;
  /**
   * Restores `keys` of the raw object of the first effect whose desc has
   * `key` to their values at the first call, then assigns `set`. Returns
   * whether an effect was found, the keys that read `undefined` at the first
   * call (write-only, so never restored), and the keys whose restore threw
   * or reads back different (a setter that changes other keys).
   */
  applyEffectConfig(
    key: string,
    set: Record<string, unknown>,
    keys: string[],
  ): { found: boolean; unreadable: string[]; unrestored: string[] };
};

export function installBench(opts: BenchInitOptions): void {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const twoFrames = () =>
    new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const freezeCloud = (h: any) => {
    const e = h?.ref?.raw?.rawEffect;
    if (!e?.localWeatherVelocity) return false;
    e.localWeatherVelocity.set(0, 0);
    e.shapeVelocity.set(0, 0, 0);
    e.shapeDetailVelocity.set(0, 0, 0);
    return true;
  };
  const track = (desc: any, h: any) => {
    bench.effects.push({ desc, h });
    // An effect's instance may still be loading: retry until it exists.
    if (opts.freezeClouds && !freezeCloud(h)) {
      const t = setInterval(() => freezeCloud(h) && clearInterval(t), 0);
      setTimeout(() => clearInterval(t), 30000);
    }
  };
  const bench: BenchApi = {
    views: [],
    effects: [],
    trackGlResources: !!opts.trackGlResources,
    gl: { counts: {}, ms: {} },
    register(view: any) {
      if (bench.views.includes(view)) return;
      bench.views.push(view);
      // A page may add effects before it registers the view (a probe
      // exposed last). On a build without `ThreeView.effects` the fallback
      // also lists the view's render passes. The Vite plugin registers the
      // view in `init()` before its view context exists, so there the
      // `addEffect` wrapper below tracks the passes. Remove the fallback once
      // no compared build lacks `ThreeView.effects`.
      for (const h of view.effects ?? view.viewContext?._getEffects() ?? []) {
        track({ [h.ref.getKey()]: {} }, h);
      }
      const add = view.addEffect.bind(view);
      view.addEffect = (desc: any, ...rest: any[]) => {
        const h = add(desc, ...rest);
        track(desc, h);
        return h;
      };
    },
    view() {
      const v = bench.views[0];
      if (!v) throw new Error("no ThreeView registered on __navaraBench");
      return v;
    },
    async waitIdle(timeoutMs) {
      const view = bench.view();
      let idle = false;
      const on = () => {
        idle = true;
      };
      view.on("idle", on);
      // The idle flag lags the caller's last change by a frame.
      await twoFrames();
      const t0 = performance.now();
      while (!idle && !view._isIdle && performance.now() - t0 < timeoutMs) {
        await sleep(100);
      }
      view.off?.("idle", on);
      return idle || !!view._isIdle;
    },
    async goTo(pose) {
      const idle = await bench.waitIdle(30000);
      if (!pose) return idle;
      bench.view().setCamera({ roll: 0, ...pose });
      await sleep(300);
      return bench.waitIdle(30000);
    },
    async settle({ pose, minMs = 6000, maxMs = 60000, freeze, hideUi = true }) {
      const view = bench.view();
      // Let the page finish its own camera setup before taking over the pose.
      await bench.waitIdle(30000);
      if (pose) view.setCamera({ roll: 0, ...pose });
      if (freeze) bench.freezeClouds();
      if (hideUi) bench.hideUi();
      // Jiggle so streaming keeps refining, until idle. With a pose, around
      // the requested one: getCamera() still returns the previous one here.
      // Without, around the current camera each time, so a page that frames
      // its content late (after its own fetch) is not reset.
      const requested = pose ? { roll: 0, ...pose } : undefined;
      let idle = false;
      const on = () => {
        idle = true;
      };
      view.on("idle", on);
      const t0 = performance.now();
      let k = 0;
      let base = requested ?? view.getCamera();
      while (performance.now() - t0 < maxMs) {
        await sleep(1000);
        if (idle && performance.now() - t0 > minMs) break;
        idle = false;
        if (!requested && k % 2 === 0) base = view.getCamera();
        view.setCamera({
          ...base,
          height: base.height * (k++ % 2 ? 1 : 1.0005),
        });
      }
      view.off?.("idle", on);
      // The idle above may have been at the nudged pose: report the one at
      // the pose the capture uses.
      view.setCamera(base);
      const left = maxMs - (performance.now() - t0);
      const idleAtBase = await bench.waitIdle(Math.max(5000, left));
      return {
        settledMs: Math.round(performance.now() - t0),
        idle: idle && idleAtBase,
      };
    },
    freezeClouds() {
      for (const { h } of bench.effects) freezeCloud(h);
    },
    hideUi() {
      const style = document.createElement("style");
      style.textContent = "body *:not(canvas){visibility:hidden !important}";
      document.head.appendChild(style);
      const canvas = bench.view()._renderer.domElement as HTMLElement;
      for (let p = canvas.parentElement; p; p = p.parentElement) {
        p.style.setProperty("visibility", "visible", "important");
      }
    },
    setAnimation(on) {
      bench.view()._renderFlag.animation = on;
    },
    env() {
      const view = bench.view();
      const r = view._renderer;
      const gl = r.getContext();
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      return {
        reversed: !!r.capabilities.reversedDepthBuffer,
        logarithmic: !!r.capabilities.logarithmicDepthBuffer,
        memory: view.memoryStats() ?? null,
        info: { ...r.info.memory, programs: r.info.programs?.length ?? 0 },
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "?",
      };
    },
    pickGrid({ cols, rows, kinds }) {
      const view = bench.view();
      const rect = view._renderer.domElement.getBoundingClientRect();
      const vec = (p: any) =>
        p ? ([p.x, p.y, p.z] as [number, number, number]) : null;
      const out: PickPoint[] = [];
      for (let gy = 1; gy <= rows; gy++) {
        for (let gx = 1; gx <= cols; gx++) {
          const x = rect.left + (rect.width * gx) / (cols + 1);
          const y = rect.top + (rect.height * gy) / (rows + 1);
          const p: PickPoint = { gx, gy };
          if (kinds.includes("terrain")) {
            p.terrain = vec(view.pickTerrainPosition(x, y));
          }
          if (kinds.includes("depth"))
            p.depth = vec(view.pickDepthPosition(x, y));
          out.push(p);
        }
      }
      return out;
    },
    async gpuFrameTime({ frames, warmup }) {
      const view = bench.view();
      const gl = view._renderer.getContext();
      const ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
      if (!ext) return { error: "no EXT_disjoint_timer_query_webgl2" };
      const pending: WebGLQuery[] = [];
      const done: number[] = [];
      let active: WebGLQuery | null = null;
      // Brackets the whole frame: every pass the view renders.
      const pre = () => {
        if (active) return;
        active = gl.createQuery();
        gl.beginQuery(ext.TIME_ELAPSED_EXT, active);
      };
      const post = () => {
        if (!active) return;
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        pending.push(active);
        active = null;
      };
      const poll = () => {
        while (
          pending.length &&
          gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)
        ) {
          const q = pending.shift() as WebGLQuery;
          if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) {
            done.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
          }
          gl.deleteQuery(q);
        }
      };
      const renders: number[] = [];
      const onFrame = (t: any) => {
        if (t.rendered !== false) renders.push(t.renderMs);
      };
      view.on("preRender", pre);
      view.on("postRender", post);
      view.on("frame", onFrame);
      view._renderFlag.animation = true;
      const cpu: number[] = [];
      await new Promise<void>((resolve) => {
        let i = 0;
        let last = 0;
        const step = (now: number) => {
          poll();
          if (i > warmup && last) cpu.push(now - last);
          last = now;
          if (++i > frames + warmup) return resolve();
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
      view._renderFlag.animation = false;
      view.off?.("preRender", pre);
      view.off?.("postRender", post);
      view.off?.("frame", onFrame);
      for (let k = 0; k < 50 && pending.length; k++) {
        await sleep(20);
        poll();
      }
      const gpu = done.slice(warmup).sort((a, b) => a - b);
      const cs = cpu.sort((a, b) => a - b);
      const q = (xs: number[], p: number) => xs[Math.floor(xs.length * p)];
      return {
        n: gpu.length,
        gpuP50: q(gpu, 0.5),
        gpuP90: q(gpu, 0.9),
        frameP50: q(cs, 0.5),
        frameP95: q(cs, 0.95),
        frameMean: cs.reduce((a, b) => a + b, 0) / Math.max(1, cs.length),
        renderMs:
          renders.slice(warmup).reduce((a, b) => a + b, 0) /
          Math.max(1, renders.length - warmup),
        reversed: !!view._renderer.capabilities.reversedDepthBuffer,
      };
    },
    async syncFrameTime({ frames, warmup }) {
      const view = bench.view();
      const gl = view._renderer.getContext();
      const px = new Uint8Array(4);
      const spans: number[] = [];
      const ends: number[] = [];
      let t0 = -1;
      const pre = () => {
        t0 = performance.now();
      };
      // Reads the default framebuffer, restoring the bindings three.js caches.
      const post = () => {
        if (t0 < 0) return;
        const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
        const pack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        if (pack) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
        if (pack) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
        const t1 = performance.now();
        spans.push(t1 - t0);
        ends.push(t1);
        t0 = -1;
      };
      view.on("preRender", pre);
      view.on("postRender", post);
      view._renderFlag.animation = true;
      const deadline = performance.now() + 120000;
      while (spans.length <= frames + warmup && performance.now() < deadline) {
        await sleep(50);
      }
      view._renderFlag.animation = false;
      view.off?.("preRender", pre);
      view.off?.("postRender", post);
      const s = spans.slice(warmup).sort((a, b) => a - b);
      const iv = ends
        .slice(warmup + 1)
        .map((t, i) => t - ends[warmup + i])
        .sort((a, b) => a - b);
      const q = (xs: number[], p: number) => xs[Math.floor(xs.length * p)];
      return {
        n: s.length,
        spanP50: q(s, 0.5),
        spanP90: q(s, 0.9),
        intervalP50: q(iv, 0.5),
        intervalP90: q(iv, 0.9),
        reversed: !!view._renderer.capabilities.reversedDepthBuffer,
      };
    },
    applyEffectConfig(key, set, keys) {
      const entry = bench.effects.find((e) => e.desc && key in e.desc);
      const raw = entry?.h?.ref?.raw;
      if (!raw) return { found: false, unreadable: [], unrestored: [] };
      const initial: Map<string, { has: boolean; value: unknown }> =
        (entry as any).initial ??
        ((entry as any).initial = new Map(
          keys.map((k) => [k, { has: k in raw, value: raw[k] }]),
        ));
      const unreadable: string[] = [];
      const unrestored = new Set<string>();
      for (const [k, v] of initial) {
        if (v.has && v.value === undefined) unreadable.push(k);
        else if (!v.has) Reflect.deleteProperty(raw, k);
        else {
          try {
            raw[k] = v.value;
          } catch {
            unrestored.add(k);
          }
        }
      }
      for (const [k, v] of initial) {
        const primitive = v.value === null || typeof v.value !== "object";
        if (v.has && v.value !== undefined && primitive) {
          if (!Object.is(raw[k], v.value)) unrestored.add(k);
        }
      }
      for (const [k, v] of Object.entries(set)) raw[k] = v;
      return { found: true, unreadable, unrestored: [...unrestored] };
    },
  };
  (globalThis as any).__navaraBench = bench;
  if (!opts.countGl) return;
  // Spector-style command counting, in-process.
  const SYNC = new Set([
    "readPixels",
    "getError",
    "clientWaitSync",
    "finish",
    "getBufferSubData",
  ]);
  const { counts, ms } = bench.gl;
  for (const proto of [
    WebGL2RenderingContext.prototype,
    WebGLRenderingContext.prototype,
  ] as any[]) {
    for (const k of Object.getOwnPropertyNames(proto)) {
      const d = Object.getOwnPropertyDescriptor(proto, k);
      if (!d || typeof d.value !== "function" || k === "constructor") continue;
      const f = d.value;
      proto[k] = SYNC.has(k)
        ? function (this: unknown, ...a: unknown[]) {
            const t = performance.now();
            try {
              return f.apply(this, a);
            } finally {
              counts[k] = (counts[k] || 0) + 1;
              ms[k] = (ms[k] || 0) + performance.now() - t;
            }
          }
        : function (this: unknown, ...a: unknown[]) {
            counts[k] = (counts[k] || 0) + 1;
            return f.apply(this, a);
          };
    }
  }
}
