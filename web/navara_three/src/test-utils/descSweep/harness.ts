import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Material, type WebGLRenderer } from "three";

import ThreeView, {
  type EffectHandle,
  type MRTPassEffectDesc,
  type ViewContext,
} from "../..";

export type SweepView = ThreeView<DefaultDescriptions>;

/** What ThreeView keeps private and the sweep reads. */
export type ViewInternals = {
  _renderer: WebGLRenderer;
  viewContext: ViewContext;
  mrtPass: EffectHandle<MRTPassEffectDesc>;
};

export const internals = (view: SweepView) => view as unknown as ViewInternals;

/** The depth buffer a view draws with, as ThreeView's options select it. */
export const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { reversedDepthBuffer: false, logarithmicDepthBuffer: true },
  standard: { reversedDepthBuffer: false, logarithmicDepthBuffer: false },
} as const;
export type DepthModeName = keyof typeof DEPTH_MODES;

export type RegisteredKind = "mesh" | "effect" | "light" | "motion";

/** A view with DefaultPlugin, and every key registered on it by kind. */
export type BootedView = {
  view: SweepView;
  plugin: DefaultPlugin;
  registered: Record<RegisteredKind, Set<string>>;
  /** The mode the renderer draws in; reversed falls back where unsupported. */
  depthMode: DepthModeName;
  dispose(): void;
};

/** Size of the canvas in CSS pixels: small, as SwiftShader shades on the CPU. */
export const VIEW_SIZE = 128;

export async function bootView(mode: DepthModeName): Promise<BootedView> {
  const container = document.createElement("div");
  container.style.cssText = `width:${VIEW_SIZE}px;height:${VIEW_SIZE}px;position:relative`;
  document.body.appendChild(container);
  const view: SweepView = new ThreeView<DefaultDescriptions>({
    container,
    animation: true,
    shadow: true,
    pixelRatio: 1,
    ...DEPTH_MODES[mode],
  });
  const registered: BootedView["registered"] = {
    mesh: new Set(),
    effect: new Set(),
    light: new Set(),
    motion: new Set(),
  };
  // Wrapped before init, which runs the plugin's registrations and the
  // view's own: a key no case covers then fails the coverage test.
  const record = <F extends (name: string, ...rest: never[]) => void>(
    kind: RegisteredKind,
    register: F,
  ) =>
    ((name: string, ...rest: never[]) => {
      registered[kind].add(name);
      register(name, ...rest);
    }) as F;
  view.registerMesh = record("mesh", view.registerMesh.bind(view));
  view.registerEffect = record("effect", view.registerEffect.bind(view));
  view.registerLight = record("light", view.registerLight.bind(view));
  view.registerMotion = record("motion", view.registerMotion.bind(view));
  const plugin = new DefaultPlugin();
  view.addPlugin(plugin);
  await view.init();
  const capabilities = internals(view)._renderer.capabilities;
  const depthMode: DepthModeName = capabilities.reversedDepthBuffer
    ? "reversed"
    : capabilities.logarithmicDepthBuffer
      ? "logarithmic"
      : "standard";
  return {
    view,
    plugin,
    registered,
    depthMode,
    dispose() {
      view.dispose();
      container.remove();
    },
  };
}

/** Resolves after `n` animation frames. */
export const frames = (n: number) =>
  new Promise<void>((resolve) => {
    let count = 0;
    const tick = () => (++count < n ? requestAnimationFrame(tick) : resolve());
    requestAnimationFrame(tick);
  });

/**
 * What went wrong while a case drew: shader compile or link errors,
 * uncaught errors and rejections, `console.error` calls, and WebGL errors.
 */
export class FaultLog {
  readonly faults: string[] = [];
  private readonly restore: (() => void)[] = [];
  private renderer: WebGLRenderer | undefined;

  /**
   * Listens for uncaught errors, rejections and `console.error` from now
   * on: before the view boots, so a fault while booting is noted too.
   */
  constructor() {
    const onError = (event: ErrorEvent) => {
      this.faults.push(`uncaught: ${String(event.error ?? event.message)}`);
      // Recorded here, so Vitest does not fail the file for it as well.
      event.preventDefault();
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      this.faults.push(`unhandled rejection: ${String(event.reason)}`);
      event.preventDefault();
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    const consoleError = console.error;
    console.error = (...args: unknown[]) => {
      this.faults.push(`console.error: ${args.map(String).join(" ")}`);
      consoleError(...args);
    };
    this.restore.push(
      () => window.removeEventListener("error", onError),
      () => window.removeEventListener("unhandledrejection", onRejection),
      () => (console.error = consoleError),
    );
  }

  /** Notes the shader errors and WebGL errors of `renderer` too. */
  watch(renderer: WebGLRenderer): void {
    this.renderer = renderer;
    renderer.debug.checkShaderErrors = true;
    renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
      const log =
        gl.getShaderInfoLog(fragment) ||
        gl.getShaderInfoLog(vertex) ||
        gl.getProgramInfoLog(program) ||
        "";
      this.faults.push(
        `shader: ${log.split("\n").filter(Boolean).slice(0, 3).join(" | ")}`,
      );
    };
  }

  /** Moves the WebGL errors raised since the last call into the log. */
  collectGlErrors(): void {
    if (!this.renderer) return;
    const gl = this.renderer.getContext();
    for (let error = gl.getError(); error !== gl.NO_ERROR;) {
      this.faults.push(`WebGL error 0x${error.toString(16)}`);
      error = gl.getError();
    }
  }

  /** Empties the log and the context's pending WebGL errors. */
  clear(): void {
    this.collectGlErrors();
    this.faults.length = 0;
  }

  dispose(): void {
    for (const restore of this.restore) restore();
  }
}

/** What a wrapped pass did: its draw calls and the programs it bound. */
export type PassScope = { draws: number; programs: Set<WebGLProgram> };

/**
 * The programs `gl.useProgram` binds, so a case can tell what it drew, and
 * the draw calls made inside a function {@link ProgramsUsed.scoped} wraps.
 */
export class ProgramsUsed {
  readonly programs = new Set<WebGLProgram>();
  private readonly restore: (() => void)[] = [];
  private scopes: PassScope[] = [];

  constructor(renderer: WebGLRenderer) {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const programs = this.programs;
    const useProgram = gl.useProgram;
    const scopes = () => this.scopes;
    gl.useProgram = function (program) {
      if (program) {
        programs.add(program);
        for (const scope of scopes()) scope.programs.add(program);
      }
      useProgram.call(this, program);
    };
    this.restore.push(() => (gl.useProgram = useProgram));
    for (const name of [
      "drawArrays",
      "drawElements",
      "drawArraysInstanced",
      "drawElementsInstanced",
    ] as const) {
      const draw = gl[name] as (...args: unknown[]) => void;
      (gl as unknown as Record<string, unknown>)[name] = function (
        this: WebGL2RenderingContext,
        ...args: unknown[]
      ) {
        for (const scope of scopes()) scope.draws++;
        draw.apply(this, args);
      };
      this.restore.push(
        () => ((gl as unknown as Record<string, unknown>)[name] = draw),
      );
    }
  }

  /** Counts from now on. */
  reset(): Set<WebGLProgram> {
    const before = new Set(this.programs);
    this.programs.clear();
    return before;
  }

  /**
   * Wraps the method `name` of `target` so the draw calls made and the
   * programs bound inside it are noted in the returned object.
   */
  scoped(target: Record<string, unknown>, name: string): PassScope {
    const scope: PassScope = { draws: 0, programs: new Set() };
    const method = target[name] as (...args: unknown[]) => unknown;
    const scopes = this.scopes;
    target[name] = function (this: unknown, ...args: unknown[]) {
      scopes.push(scope);
      try {
        return method.apply(this, args);
      } finally {
        scopes.splice(scopes.indexOf(scope), 1);
      }
    };
    return scope;
  }

  dispose(): void {
    for (const restore of this.restore) restore();
  }
}

/** A frame of a construction's stack, in the module the browser ran. */
type Frame = { fn: string; url: string; line: number; column: number };

/** Where a ShaderMaterial was constructed in a workspace source file. */
export type MaterialSite = {
  /** Path from the workspace's `web/`, e.g. `navara_three_default_descs/src/meshes/rain.ts`. */
  file: string;
  /** The frame in that file, to be mapped back to its source line. */
  frame: Frame;
};

const FRAME = /^\s*at (?:(.*?) \()?(\S+?):(\d+):(\d+)\)?$/;
const WORKSPACE_FILE =
  /\/(navara_three(?:_default_descs|_default_plugin)?)\/(src\/[^?]+\.ts)(?:\?|$)/;
const SERVED_SRC_FILE = /^https?:\/\/[^/]+\/(src\/[^?]+\.ts)(?:\?|$)/;

/** The workspace file a served module comes from, if it is one. */
function workspaceFile(url: string): string | undefined {
  const workspace = WORKSPACE_FILE.exec(url);
  if (workspace) return `${workspace[1]}/${workspace[2]}`;
  // navara_three's own modules are served from the root as `/src/…`.
  const own = SERVED_SRC_FILE.exec(url);
  return own ? `navara_three/${own[1]}` : undefined;
}

/**
 * The construction site in `stack`: the frame that called three's
 * ShaderMaterial (or RawShaderMaterial) constructor, when it is in a
 * workspace source. A material a dependency builds (postprocessing's, or a
 * `clone()` in three) is no site of Navara's, even when a Navara function
 * called the dependency; one a test builds is none either.
 */
function siteOf(stack: string): MaterialSite | "test" | undefined {
  const frames = stack
    .split("\n")
    .map((line) => FRAME.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m): Frame => ({
      fn: m[1] ?? "",
      url: m[2],
      line: Number(m[3]),
      column: Number(m[4]),
    }));
  // Past the interceptor's frame and three's constructors.
  let i = frames.findIndex((f) => f.fn === "new ShaderMaterial");
  if (i < 0) return undefined;
  while (frames[i + 1]?.fn === "new RawShaderMaterial") i++;
  const caller = frames[i + 1];
  if (!caller) return undefined;
  if (caller.url.includes(".test.ts")) return "test";
  const file = workspaceFile(caller.url);
  return file ? { file, frame: caller } : undefined;
}

/** Decodes the base64 VLQ values of one source map segment. */
function decodeVlq(segment: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(
        char,
      );
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
    } else {
      values.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }
  return values;
}

/**
 * Maps a position of a served module back to its source line through the
 * inline source map Vite serves it with: each generated line's segments
 * are `[column, source, line, column]` deltas.
 */
class SourceLines {
  private readonly maps = new Map<string, Promise<number[][][]>>();

  /** The 1-based source line of `frame`. */
  async lineOf(frame: Frame): Promise<number> {
    const lines = await this.mapOf(frame.url);
    const segments = lines[frame.line - 1] ?? [];
    let best: number[] | undefined;
    for (const segment of segments) {
      if (segment[0] <= frame.column - 1) best = segment;
    }
    if (!best || best.length < 3) {
      throw new Error(`no source position for ${frame.url}:${frame.line}`);
    }
    return best[2] + 1;
  }

  private mapOf(url: string): Promise<number[][][]> {
    let map = this.maps.get(url);
    if (!map) {
      map = fetch(url)
        .then((response) => response.text())
        .then((code) => {
          const inline =
            /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,(\S+)\s*$/.exec(
              code,
            );
          if (!inline) throw new Error(`no inline source map in ${url}`);
          const { mappings } = JSON.parse(atob(inline[1])) as {
            mappings: string;
          };
          // Absolute positions from the deltas: column per line, the rest
          // across lines.
          let source = 0;
          let sourceLine = 0;
          let sourceColumn = 0;
          return mappings.split(";").map((line) => {
            let column = 0;
            return line
              .split(",")
              .filter(Boolean)
              .map((segment) => {
                const v = decodeVlq(segment);
                column += v[0];
                if (v.length < 4) return [column];
                source += v[1];
                sourceLine += v[2];
                sourceColumn += v[3];
                return [column, source, sourceLine, sourceColumn];
              });
          });
        });
      this.maps.set(url, map);
    }
    return map;
  }
}

/** A construction site, by its source line or by the class it constructs. */
export type CompiledSite = {
  file: string;
  /** 1-based source line of the construction. */
  line: number;
  /** `new <Class>` for a subclass constructor's `super(…)`, else the enclosing function. */
  fn: string;
};

/**
 * Records where each ShaderMaterial (and RawShaderMaterial) is constructed,
 * by intercepting the `isShaderMaterial` flag three's constructor assigns,
 * so a material that compiles can be traced to its construction site.
 */
export class MaterialSites {
  // Held for the whole run: a deleted descriptor's material drops its
  // program, and the sites of the ones compiled are read before that.
  private readonly materials: { material: Material; site: MaterialSite }[] = [];
  private readonly compiledFrames = new Map<string, MaterialSite>();
  private readonly lines = new SourceLines();

  constructor() {
    const materials = this.materials;
    Object.defineProperty(Material.prototype, "isShaderMaterial", {
      configurable: true,
      set(this: Material, value: boolean) {
        Object.defineProperty(this, "isShaderMaterial", {
          value,
          writable: true,
          configurable: true,
          enumerable: true,
        });
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 30;
        const stack = new Error().stack ?? "";
        Error.stackTraceLimit = limit;
        const site = siteOf(stack);
        if (site && site !== "test") materials.push({ material: this, site });
      },
    });
  }

  /** Notes the sites of the materials that hold a program now. */
  collect(renderer: WebGLRenderer): void {
    for (const { material, site } of this.materials) {
      const properties = renderer.properties.get(material) as {
        currentProgram?: unknown;
      };
      if (!properties.currentProgram) continue;
      const { url, line, column } = site.frame;
      this.compiledFrames.set(`${url}:${line}:${column}`, site);
    }
  }

  /** The sites of every material that held a program when collected. */
  async compiled(): Promise<CompiledSite[]> {
    return Promise.all(
      [...this.compiledFrames.values()].map(async ({ file, frame }) => ({
        file,
        line: await this.lines.lineOf(frame),
        fn: frame.fn,
      })),
    );
  }

  dispose(): void {
    delete (Material.prototype as { isShaderMaterial?: boolean })
      .isShaderMaterial;
  }
}
