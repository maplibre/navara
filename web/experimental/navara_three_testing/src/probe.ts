import type { LoadSequence } from "./loadSequence.js";
import { wasmBuildOf, type WasmBuild } from "./wasmBuild.js";

/**
 * The part of a `ThreeView` the probe reads. Any `ThreeView` satisfies it.
 */
export type ProbeView = {
  on(type: "idle", listener: () => void): unknown;
  memoryStats():
    | { retainedTiles3d?: number; gpuBytesEst?: number; bufferCount?: number }
    | undefined;
};

/**
 * Machine-readable state of a page, exposed as `window.__navaraProbe` for
 * UI property tests (Bombadil, Playwright). Tests read `state()` and drive
 * the page through `actions`; they never reach into the page's variables.
 */
export type DebugProbe<P, A> = {
  state: () => ProbeState<P>;
  actions: A;
  /**
   * Renders `frames` frames even when nothing changed (the view renders on
   * demand, so a static page draws nothing to measure), then resolves.
   */
  render: (frames?: number) => Promise<void>;
  /**
   * WebGL textures and buffers alive now that were created after the probe
   * was exposed, grouped by format and size. Only on a page opened by a tool
   * that asks for it (`trackGlResources`, as `leak` does); elsewhere the
   * probe leaves the WebGL context untouched and `gl()` throws.
   */
  gl: () => GlResources;
};

export type GlResources = {
  /** One row per distinct format and size, most numerous first. */
  textures: { kind: string; count: number; bytes: number }[];
  buffers: { count: number; bytes: number };
};

export type ProbeState<P> = {
  /** The engine reports no pending work (see the `ThreeView` `idle` event). */
  idle: boolean;
  /** Incremented on every `idle` event. */
  idleCount: number;
  /** Errors raised by the page or the engine since load. */
  errors: string[];
  /** How the engine WASM was compiled; time only a `release` or `debug` one. */
  wasm: WasmBuild;
  memory: ProbeMemory;
  page: P;
};

export type ProbeMemory = {
  retainedTiles3d: number;
  gpuBytesEst: number;
  bufferCount: number;
  geometries: number;
  textures: number;
};

type ViewInternals = {
  _isIdle: boolean;
  _core?: { buildKind?: () => unknown };
  _renderer: {
    info: { memory: { geometries: number; textures: number } };
    getContext(): WebGL2RenderingContext;
  };
  _renderFlag?: { animation: boolean };
};

type BenchGlobal = {
  __navaraBench?: { register(view: unknown): void; trackGlResources?: boolean };
};

/**
 * Resolves once the view is idle, or with `false` after `timeoutMs`. With
 * `loads`, first waits for the page's newest load to settle or end: a fetch
 * the page makes before it hands the engine work (a tileset.json that frames
 * the camera) is not part of the engine's idle.
 */
export function waitIdle(
  view: ProbeView,
  timeoutMs: number,
  loads?: Pick<LoadSequence, "pending">,
): Promise<boolean> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const timedOut = () => performance.now() - t0 > timeoutMs;
    // The idle flag stays set until the engine has processed the caller's
    // last change, which takes a frame.
    const afterTwoFrames = (f: () => void) =>
      requestAnimationFrame(() => requestAnimationFrame(f));
    const waitLoad = () => {
      if (timedOut()) return resolve(false);
      if (loads?.pending()) return void setTimeout(waitLoad, 100);
      afterTwoFrames(poll);
    };
    const poll = () => {
      if (loads?.pending()) return waitLoad();
      if (isIdle(view)) return resolve(true);
      if (timedOut()) return resolve(false);
      setTimeout(poll, 100);
    };
    afterTwoFrames(poll);
  });
}

function isIdle(view: ProbeView): boolean {
  // `idle` is only an event; the flag behind it is internal.
  return (view as unknown as ViewInternals)._isIdle;
}

/**
 * Publishes `window.__navaraProbe` for `view`. `page` returns the page's own
 * state (JSON-serializable); `actions` are what tests may call. Also
 * registers the view with `globalThis.__navaraBench` when a test harness
 * installed it, so the Node tools find the view without the Vite plugin.
 */
export function exposeDebugProbe<P, A>(
  view: ProbeView,
  page: () => P,
  actions: A,
): DebugProbe<P, A> {
  const errors: string[] = [];
  let idleCount = 0;
  view.on("idle", () => {
    idleCount++;
  });
  window.addEventListener("error", (e) => errors.push(String(e.message)));
  window.addEventListener("unhandledrejection", (e) =>
    errors.push(String(e.reason)),
  );
  const internals = view as unknown as ViewInternals;
  const renderer = internals._renderer;
  const gl =
    (globalThis as BenchGlobal).__navaraBench?.trackGlResources === true
      ? trackGlResources(renderer.getContext())
      : () => {
          throw new Error(
            "gl() tracks WebGL resources only on a page opened with trackGlResources (navara-testing leak does)",
          );
        };
  let rendering = 0;
  let animationBefore = false;
  const probe: DebugProbe<P, A> = {
    state: () => {
      const m = view.memoryStats();
      return {
        idle: isIdle(view),
        idleCount,
        errors: [...errors],
        wasm: wasmBuildOf(internals._core?.buildKind?.()),
        memory: {
          retainedTiles3d: m?.retainedTiles3d ?? 0,
          gpuBytesEst: m?.gpuBytesEst ?? 0,
          bufferCount: m?.bufferCount ?? 0,
          geometries: renderer.info.memory.geometries,
          textures: renderer.info.memory.textures,
        },
        page: page(),
      };
    },
    actions,
    render: async (frames = 1) => {
      // Overlapping calls share one continuous-rendering period: the last to
      // finish restores the flag the first one found.
      const flag = internals._renderFlag;
      if (flag && rendering++ === 0) {
        animationBefore = flag.animation ?? false;
        flag.animation = true;
      }
      try {
        for (let i = 0; i < frames + 1; i++) {
          await new Promise((r) => requestAnimationFrame(r));
        }
      } finally {
        if (flag && --rendering === 0) flag.animation = animationBefore;
      }
    },
    gl,
  };
  (window as unknown as { __navaraProbe: unknown }).__navaraProbe = probe;
  (globalThis as BenchGlobal).__navaraBench?.register(view);
  return probe;
}

type TexInfo = { kind: string; bytes: number };

const BYTES_PER_TEXEL: Record<number, number> = {
  0x8058: 4, // RGBA8
  0x8c43: 4, // SRGB8_ALPHA8
  0x8814: 16, // RGBA32F
  0x881a: 8, // RGBA16F
  0x822e: 4, // R32F
  0x822d: 2, // R16F
  0x8229: 1, // R8
  0x8230: 8, // RG32F
  0x822b: 2, // RG8
  0x8236: 4, // R32UI
  0x8d70: 16, // RGBA32UI
  0x8051: 3, // RGB8
  0x1908: 4, // RGBA (unsized)
  0x1907: 3, // RGB (unsized)
  0x81a6: 4, // DEPTH_COMPONENT24
  0x8cac: 4, // DEPTH_COMPONENT32F
  0x88f0: 4, // DEPTH24_STENCIL8
};

let formatNames: Map<number, string> | undefined;

function formatName(gl: WebGL2RenderingContext, f: number): string {
  if (!formatNames) {
    formatNames = new Map();
    for (const k in gl) {
      const v = (gl as unknown as Record<string, unknown>)[k];
      if (/^[A-Z][A-Z0-9_]+$/.test(k) && typeof v === "number") {
        if (!formatNames.has(v)) formatNames.set(v, k);
      }
    }
  }
  return formatNames.get(f) ?? `0x${f.toString(16)}`;
}

/**
 * Wraps the context's texture and buffer calls to keep a table of what is
 * alive, with format and size. Resources created before the call are not
 * counted; a leak shows as growth between later snapshots.
 */
function trackGlResources(gl: WebGL2RenderingContext): () => GlResources {
  const textures = new Map<WebGLTexture, TexInfo | null>();
  const buffers = new Map<WebGLBuffer, number>();
  const bound = new Map<string, WebGLTexture | null>();
  const boundBuffer = new Map<number, WebGLBuffer | null>();
  let unit: number = gl.TEXTURE0;
  const g = gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  const wrap = (name: string, after: (r: unknown, a: unknown[]) => void) => {
    const orig = g[name].bind(gl);
    g[name] = (...a: unknown[]) => {
      const r = orig(...a);
      after(r, a);
      return r;
    };
  };
  // A cube map's faces are uploaded through their own targets but bound as
  // TEXTURE_CUBE_MAP; each face upload records all six (faces are equal).
  const CUBE = 0x8513;
  const isFace = (target: number) => target >= 0x8515 && target <= 0x851a;
  const record = (target: number, info: TexInfo) => {
    const cube = target === CUBE || isFace(target);
    const t = bound.get(`${unit}:${cube ? CUBE : target}`);
    if (!t || !textures.has(t)) return;
    textures.set(
      t,
      cube ? { kind: `cube ${info.kind}`, bytes: info.bytes * 6 } : info,
    );
  };
  wrap("createTexture", (t) => textures.set(t as WebGLTexture, null));
  wrap("deleteTexture", (_r, [t]) => textures.delete(t as WebGLTexture));
  wrap("activeTexture", (_r, [u]) => (unit = u as number));
  wrap("bindTexture", (_r, [target, t]) =>
    bound.set(`${unit}:${target}`, t as WebGLTexture | null),
  );
  wrap("texStorage2D", (_r, [target, levels, f, w, h]) => {
    const [L, F, W, H] = [levels, f, w, h] as number[];
    record(target as number, {
      kind: `${formatName(gl, F)} ${W}x${H}${L > 1 ? ` mips:${L}` : ""}`,
      bytes: Math.round(
        W * H * (BYTES_PER_TEXEL[F] ?? 4) * (L > 1 ? 4 / 3 : 1),
      ),
    });
  });
  wrap("texStorage3D", (_r, [target, levels, f, w, h, d]) => {
    const [T, L, F, W, H, D] = [target, levels, f, w, h, d] as number[];
    // Mips of a 3D texture halve the depth too; a 2D array keeps its layers.
    const mips = L > 1 ? (T === 0x806f ? 8 / 7 : 4 / 3) : 1;
    record(T, {
      kind: `${formatName(gl, F)} ${W}x${H}x${D}${L > 1 ? ` mips:${L}` : ""}`,
      bytes: Math.round(W * H * D * (BYTES_PER_TEXEL[F] ?? 4) * mips),
    });
  });
  wrap("texImage2D", (_r, a) => {
    // texImage2D(target, level, internalformat, width, height, ...) or
    // texImage2D(target, level, internalformat, format, type, source).
    const [target, level, f] = a as number[];
    if (level !== 0) return;
    let w = a[3] as number;
    let h = a[4] as number;
    if (a.length === 6) {
      const src = a[5] as { width?: number; height?: number } | null;
      w = src?.width ?? 0;
      h = src?.height ?? 0;
    }
    record(target, {
      kind: `${formatName(gl, f)} ${w}x${h}`,
      bytes: w * h * (BYTES_PER_TEXEL[f] ?? 4),
    });
  });
  wrap("createBuffer", (b) => buffers.set(b as WebGLBuffer, 0));
  wrap("deleteBuffer", (_r, [b]) => buffers.delete(b as WebGLBuffer));
  wrap("bindBuffer", (_r, [target, b]) =>
    boundBuffer.set(target as number, b as WebGLBuffer | null),
  );
  // bufferData(target, size | data, usage, srcOffset?, length?): the
  // WebGL 2 overload uploads `length` elements from `srcOffset` on.
  wrap("bufferData", (_r, [target, data, _usage, srcOffset, length]) => {
    const b = boundBuffer.get(target as number);
    if (!b || !buffers.has(b)) return;
    if (typeof data === "number") {
      buffers.set(b, data);
      return;
    }
    const view = data as ArrayBufferView | null;
    const total = view?.byteLength ?? 0;
    if (srcOffset === undefined) {
      buffers.set(b, total);
      return;
    }
    // A DataView counts in bytes.
    const size =
      (view as { BYTES_PER_ELEMENT?: number } | null)?.BYTES_PER_ELEMENT ?? 1;
    const from = (srcOffset as number) * size;
    buffers.set(
      b,
      length ? (length as number) * size : Math.max(0, total - from),
    );
  });
  return () => {
    const rows = new Map<
      string,
      { kind: string; count: number; bytes: number }
    >();
    for (const info of textures.values()) {
      const kind = info?.kind ?? "(no storage)";
      const row = rows.get(kind) ?? { kind, count: 0, bytes: 0 };
      row.count++;
      row.bytes += info?.bytes ?? 0;
      rows.set(kind, row);
    }
    let bytes = 0;
    for (const n of buffers.values()) bytes += n;
    return {
      textures: [...rows.values()].sort((a, b) => b.count - a.count),
      buffers: { count: buffers.size, bytes },
    };
  };
}
