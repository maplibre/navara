import type { BoxMeshDesc } from "@navaramap/three-default-descs";
import { Pass as PostProcessingPass } from "postprocessing";
import {
  BoxGeometry,
  FloatType,
  GLSL3,
  Mesh,
  type Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CAMERA,
  CAMERA_TARGET,
  DEPTH_OF_FIELD_CASE,
  EFFECT_CASES,
  GLOBE_CASES,
  LAYER_CASES,
  LIGHT_CASES,
  MESH_CASES,
  MOTION_CASES,
  TILE_CASES,
  VIEW_CASES,
  VIEW_INTERNAL_EFFECTS,
  type SweepCase,
} from "./test-utils/descSweep/cases";
import {
  bootView,
  DEPTH_MODES,
  FaultLog,
  frames,
  type PassScope,
  internals,
  MaterialSites,
  ProgramsUsed,
  type BootedView,
  type DepthModeName,
  VIEW_SIZE,
} from "./test-utils/descSweep/harness";

import {
  EffectDesc,
  MeshDesc,
  type EffectConfig,
  type EffectUpdate,
  type MeshConfig,
  type MeshUpdate,
} from ".";

// Every descriptor DefaultPlugin registers, drawn on its own in a running
// ThreeView, in the configurations that select different shader code: it
// draws without a shader error, an uncaught error, a console error or a
// WebGL error, and binds at least one program the view did not bind before
// it was added (a descriptor that never draws fails); an effect must also
// draw in its own pass. Each depth mode is a view of its own, as the mode is
// fixed when the renderer is created. Every key the view registers needs a
// case, and every ShaderMaterial construction site in the descriptors or
// navara_three's sources needs a case that compiles it.
//
// Faults planted by hand (2026-12-16), each failing the tests named, with
// the reversed-depth cases on SwiftShader (the rain shader one also on an
// Apple M2 Pro, ANGLE Metal):
// - an undeclared identifier in rain.frag.glsl: the two rain cases;
// - the sky box material hidden: its case and the ShaderMaterial coverage;
// - `gl.enable(0xdead)` when the sky box is built: its case;
// - the fog light's downsample forced to 1, which skips its composite: the
//   ShaderMaterial coverage;
// - the fog light pass returning before it draws: the two fog light cases;
// - the sun never added to the light scene: the two sun cases;
// - SE meshes never routed to the MRT scene, the effect bit doubled, the
//   G-buffer cleared to 1: the routing test;
// - a key registered without a case: the coverage test;
// - an error thrown when the sky box is deleted: its case; thrown 3 s
//   later: the case running then;
// - a console.error while a glTF model is built: the two gltfModels cases
//   and the motion case, whose setup builds one;
// - a console.error while DefaultPlugin initializes: the test of faults
//   outside the cases;
// - what a throwing case added left undeleted: its control and the next
//   case;
// - the effect pass check, with an effect added twice under two keys whose
//   passes share one material: its control.

/**
 * The sources a ShaderMaterial may be constructed in: DefaultPlugin's
 * descriptors and navara_three's own modules, with tests left out.
 */
const SOURCES = import.meta.glob<string>(
  [
    "../../navara_three_default_descs/src/**/*.ts",
    "../../navara_three_default_plugin/src/**/*.ts",
    "./**/*.ts",
    "!**/*.test.ts",
    "!./test-utils/**",
  ],
  { query: "?raw", import: "default", eager: true },
);

/**
 * Construction sites the sweep does not compile, by the text of their
 * line: placeholders a mesh replaces before it first draws, and materials
 * other tests draw. Each must match exactly one site.
 */
const NOT_COMPILED_HERE: Record<string, { line: string; why: string }[]> = {
  "navara_three/src/heatmap/HeatmapMesh.ts": [
    {
      line: "super(new InstancedBufferGeometry(), new ShaderMaterial());",
      why: "the constructor's placeholder; `_init` sets the kernel material",
    },
  ],
  "navara_three_default_descs/src/meshes/spherePoints.ts": [
    {
      line: "const material = new ShaderMaterial();",
      why: "the constructor's placeholder; `_makePointsMat` replaces it",
    },
  ],
  "navara_three_default_descs/src/meshes/arcLine.ts": [
    {
      line: "return new Mesh(geo, new ShaderMaterial());",
      why: "the material of an arc set with no arcs, whose geometry draws nothing",
    },
  ],
  "navara_three/src/tileTexture/TileTextureCompositor.ts": [
    {
      line: "private readonly msaaResolveMaterial = new ShaderMaterial({",
      why: "the MSAA resolve of pick bakes: internalShaders.browser.test.ts",
    },
  ],
  "navara_three/src/mesh/impostor.ts": [
    {
      line: "return new RawShaderMaterial({",
      why: "the impostor bake: internalShaders.browser.test.ts",
    },
  ],
  "navara_three/src/pick/pickHelper.ts": [
    {
      line: "const material = new ShaderMaterial({",
      why: "picking: internalShaders.browser.test.ts",
    },
  ],
  "navara_three/src/pick/pickTerrain.ts": [
    {
      line: "this.material = new ShaderMaterial({",
      why: "terrain picking: internalShaders.browser.test.ts",
    },
  ],
};

/** A ShaderMaterial built here: `new ShaderMaterial(` or a subclass. */
const CONSTRUCTION =
  /\bnew\s+(?:Raw)?ShaderMaterial\s*[(<]|\bclass\s+(\w+)[^{]*\bextends\s+(?:Raw)?ShaderMaterial\b/;

/** A construction site: its 1-based line, and the class a subclass site declares. */
type Site = { line: number; text: string; subclass?: string };

/** Construction sites per source file, outside comments. */
const SHADER_MATERIAL_SITES: Record<string, Site[]> = Object.fromEntries(
  Object.entries(SOURCES)
    .map(([path, text]): [string, Site[]] => [
      path.startsWith("../../")
        ? path.slice("../../".length)
        : `navara_three/src/${path.slice("./".length)}`,
      text.split("\n").flatMap((line, index): Site[] => {
        const code = line.trim();
        if (code.startsWith("*") || code.startsWith("//")) return [];
        const match = CONSTRUCTION.exec(code);
        return match
          ? [{ line: index + 1, text: code, subclass: match[1] }]
          : [];
      }),
    ])
    .filter(([, sites]) => sites.length > 0),
);

const CASES: SweepCase[] = [
  ...MESH_CASES,
  ...MOTION_CASES,
  ...LIGHT_CASES,
  ...EFFECT_CASES,
  ...VIEW_CASES,
  ...LAYER_CASES,
  ...TILE_CASES,
  ...GLOBE_CASES,
];

/** Frames drawn before a case, so what the view binds on its own settles. */
const SETTLE_FRAMES = 3;
/** Frames without a fault a case waits for after its delete. */
const QUIET_FRAMES = 5;
/** Frames drawn after a case binds a new program, for its other passes. */
const AFTER_FRAMES = 4;
/** Longest a case may take, from its setup to binding a new program (an asset loading). */
const DRAW_TIMEOUT_MS = 60_000;
/** Longest booting a view may take (WASM, workers) on a loaded machine. */
const BOOT_TIMEOUT_MS = 120_000;

type Sweep = {
  booted: BootedView;
  faults: FaultLog;
  used: ProgramsUsed;
  sites: MaterialSites;
  /**
   * Faults raised outside every case (booting, or later than a case's
   * frames after its delete), by what ran last; a test expects none.
   */
  between: string[];
  /** The case that ran last, to name a fault raised after it. */
  last: string;
};

type Deletable = { delete(): void };

const ADD_METHODS = [
  "addMesh",
  "addEffect",
  "addLight",
  "addMotion",
  "addLayer",
  "addSource",
] as const;

/**
 * Records every handle the view's add methods return until `stop`, so what
 * a case added is deleted even when the case throws halfway.
 */
function recordAdds(view: BootedView["view"]) {
  const added: { method: string; handle: Deletable }[] = [];
  const methods = view as unknown as Record<
    string,
    (...args: unknown[]) => Deletable
  >;
  const originals = ADD_METHODS.map((method) => {
    const original = methods[method];
    methods[method] = (...args: unknown[]) => {
      const handle = original.apply(view, args);
      added.push({ method, handle });
      return handle;
    };
    return () => (methods[method] = original);
  });
  return {
    added,
    stop: () => originals.forEach((restore) => restore()),
  };
}

/** The post-processing pass an effect handle draws with, once created. */
function passOf(handle: Deletable): Record<string, unknown> | undefined {
  const raw = (handle as { ref?: { raw?: unknown } }).ref?.raw as
    { rawPass?: unknown; render?: unknown } | undefined;
  const pass = (raw?.rawPass ?? raw) as Record<string, unknown> | undefined;
  return typeof pass?.render === "function" ? pass : undefined;
}

/**
 * Moves the faults pending now to `sweep.between`, under what ran before;
 * also printed, as a run filtered with `-t` may leave out the test that
 * reads them.
 */
function takeBetween(sweep: Sweep): void {
  sweep.faults.collectGlErrors();
  const between = sweep.faults.faults.map(
    (fault) => `after ${sweep.last}: ${fault}`,
  );
  if (between.length > 0) console.warn("outside the cases:", between);
  sweep.between.push(...between);
  sweep.faults.faults.length = 0;
}

/**
 * Draws the case and returns what went wrong. Its setup is added first and
 * the frames settle; then the case is added and drawn until it binds a
 * program the view did not bind in the frames before it (and, for an
 * effect, until each effect it added binds a new program in its own
 * pass); then all it added is deleted, and frames are drawn until
 * {@link QUIET_FRAMES} pass without a fault. A fault raised from its start
 * (camera, setup, settling) to then is the case's; one pending when it
 * starts (booting) goes to `sweep.between`, under what ran before it. A
 * fault raised later still, from a timer, fails whatever case runs then:
 * nothing tells which case it came from.
 */
async function drawCase(
  sweep: Sweep,
  c: SweepCase,
  timeoutMs = DRAW_TIMEOUT_MS,
): Promise<string[]> {
  const { booted, faults, used } = sweep;
  const problems: string[] = [];
  const noteFaults = (when: string) => {
    faults.collectGlErrors();
    problems.push(...faults.faults.map((fault) => `${when}: ${fault}`));
    faults.faults.length = 0;
  };
  // Pending before the case starts: not the case's (a fault later than
  // the quiet frames after the case before).
  takeBetween(sweep);
  sweep.last = caseName(c);
  const deadline = performance.now() + timeoutMs;
  const recorder = recordAdds(booted.view);
  const returned: Deletable[] = [];
  try {
    if (c.camera) booted.view.setCamera(c.camera);
    if (c.setup) returned.push(...(await c.setup(booted)));
    await frames(SETTLE_FRAMES);
    used.reset();
    await frames(SETTLE_FRAMES);
    const baseline = used.reset();
    noteFaults("before the case");
    const fromCase = recorder.added.length;
    let addFailed = false;
    try {
      returned.push(...(await c.add(booted)));
    } catch (error) {
      addFailed = true;
      problems.push(`add: ${String(error)}`);
    }
    const effects = recorder.added
      .slice(fromCase)
      .filter(({ method }) => c.kind === "effect" && method === "addEffect")
      .map(({ handle }) => ({
        handle,
        scope: undefined as PassScope | undefined,
      }));
    const newPrograms = () =>
      [...used.programs].filter((program) => !baseline.has(program));
    // A program the view did not bind before, bound inside the effect's pass.
    const ownProgram = (scope: PassScope | undefined) =>
      !!scope &&
      scope.draws > 0 &&
      [...scope.programs].some((program) => !baseline.has(program));
    const effectsDrawn = () =>
      effects.every((effect) => {
        const pass = effect.scope ? undefined : passOf(effect.handle);
        if (pass) effect.scope = used.scoped(pass, "render");
        return ownProgram(effect.scope);
      });
    // Both every frame: an effect's pass is watched from when it exists,
    // whether or not anything new was bound yet.
    const done = () => {
      const drawn = effectsDrawn();
      return (newPrograms().length > 0 || !!c.sameProgramsBecause) && drawn;
    };
    while (
      !done() &&
      !addFailed &&
      faults.faults.length === 0 &&
      performance.now() < deadline
    ) {
      booted.view.forceUpdate();
      await frames(1);
    }
    await frames(AFTER_FRAMES);
    noteFaults("while drawing");
    if (newPrograms().length === 0 && !c.sameProgramsBecause) {
      problems.push("bound no program the view did not bind without it");
    }
    for (const { scope } of effects) {
      if (!scope) problems.push("found no pass of the effect to watch");
      else if (scope.draws === 0) problems.push("its effect pass drew nothing");
      else if (!ownProgram(scope)) {
        problems.push(
          "its effect pass bound no program the view had not bound",
        );
      }
    }
    // Read before the delete, which disposes the materials and their programs.
    sweep.sites.collect(internals(booted.view)._renderer);
  } finally {
    recorder.stop();
    // What the case returned, in its order (a layer before its source),
    // then what it added and did not return, newest first.
    const rest = recorder.added
      .map(({ handle }) => handle)
      .filter((handle) => !returned.includes(handle))
      .reverse();
    for (const handle of [...returned, ...rest]) {
      try {
        handle.delete();
      } catch (error) {
        problems.push(`delete: ${String(error)}`);
      }
    }
    if (c.camera) booted.view.setCamera(CAMERA);
    for (let quiet = 0, n = 0; quiet < QUIET_FRAMES && n < 60; n++) {
      const before = faults.faults.length;
      await frames(1);
      faults.collectGlErrors();
      quiet = faults.faults.length === before ? quiet + 1 : 0;
    }
    noteFaults("after the delete");
  }
  return problems;
}

/**
 * One material for every pass of the reused-program control, so a second
 * pass binds only the program the first already compiled.
 */
const sharedPassMaterial = new ShaderMaterial({
  vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
  fragmentShader: "void main() { gl_FragColor = vec4(0.5); }",
  depthTest: false,
  depthWrite: false,
});

/** A pass that draws a full-screen triangle with {@link sharedPassMaterial}. */
class SharedMaterialPass extends PostProcessingPass {
  constructor() {
    super("SharedMaterialPass");
    this.fullscreenMaterial = sharedPassMaterial;
  }

  get visible() {
    return this.enabled;
  }
  set visible(value: boolean) {
    this.enabled = value;
  }

  override render(
    renderer: WebGLRenderer,
    _input: WebGLRenderTarget,
    output: WebGLRenderTarget,
  ): void {
    renderer.setRenderTarget(this.renderToScreen ? null : output);
    renderer.render(this.scene, this.camera);
  }
}

/** An effect whose pass binds no program of its own when added twice. */
class ReusedProgramControlDesc extends EffectDesc<
  EffectConfig,
  EffectUpdate,
  SharedMaterialPass
> {
  static key = "reusedProgramControl";
  static insertBefore = ["final"];

  createPass() {
    return new SharedMaterialPass();
  }
}

/** The same effect under another key, as a key is added once. */
class ReusedProgramControlSecondDesc extends ReusedProgramControlDesc {
  static override key = "reusedProgramControlSecond";
}

/** A mesh whose fragment shader does not compile. */
class BrokenControlDesc extends MeshDesc<MeshConfig, MeshUpdate, Mesh> {
  createMesh(): Mesh {
    return new Mesh(
      new BoxGeometry(150, 150, 150),
      new ShaderMaterial({
        fragmentShader: "void main() { gl_FragColor = vec4(undeclaredValue); }",
      }),
    );
  }
}

const caseName = (c: SweepCase) => `${c.kind} ${c.key} (${c.variant})`;

describe.each(Object.keys(DEPTH_MODES) as DepthModeName[])(
  "%s depth",
  (mode) => {
    let sweep: Sweep;

    beforeAll(async () => {
      // Before the view, so the materials it builds and the faults while it
      // boots are noted too.
      const sites = new MaterialSites();
      const faults = new FaultLog();
      const booted = await bootView(mode);
      const renderer = internals(booted.view)._renderer;
      faults.watch(renderer);
      booted.view.setCamera(CAMERA);
      sweep = {
        booted,
        faults,
        used: new ProgramsUsed(renderer),
        sites,
        between: [],
        last: "booting the view",
      };
      await frames(10);
    }, BOOT_TIMEOUT_MS);

    afterAll(() => {
      sweep?.used.dispose();
      sweep?.faults.dispose();
      sweep?.booted.dispose();
      sweep?.sites.dispose();
    });

    it("draws in the depth mode it was created for", () => {
      expect(sweep.booted.depthMode).toBe(mode);
    });

    it("has a case for every descriptor the view registers", () => {
      const covered = new Set(
        [...CASES, DEPTH_OF_FIELD_CASE].map((c) => `${c.kind} ${c.key}`),
      );
      const missing = Object.entries(sweep.booted.registered).flatMap(
        ([kind, keys]) =>
          [...keys]
            .filter(
              (key) =>
                !covered.has(`${kind} ${key}`) &&
                !(kind === "effect" && key in VIEW_INTERNAL_EFFECTS),
            )
            .map((key) => `${kind} ${key}`),
      );
      expect(missing).toEqual([]);
    });

    // Controls: the checks a case passes must fail on these.
    it("reports a mesh whose shader does not compile", async () => {
      sweep.booted.view.registerMesh("brokenControl", BrokenControlDesc);
      const problems = await drawCase(sweep, {
        kind: "mesh",
        key: "brokenControl",
        variant: "control",
        add: ({ view }) => [
          view.addMesh({
            brokenControl: {},
            geodetic: { ...CAMERA_TARGET, height: 75 },
          } as unknown as Parameters<typeof view.addMesh>[0]),
        ],
      });
      // The shader error, three's console report of it and the
      // INVALID_OPERATION of drawing with the unlinked program; nothing else.
      expect(problems.some((p) => p.includes("undeclaredValue"))).toBe(true);
      expect(
        problems.filter(
          (p) =>
            !/undeclaredValue|THREE\.WebGLProgram|THREE\.WebGLShader|WebGL error 0x502$/.test(
              p,
            ),
        ),
      ).toEqual([]);
    });

    it("deletes what a case added when the case throws", async () => {
      let object: Object3D | undefined;
      const problems = await drawCase(sweep, {
        kind: "mesh",
        key: "box",
        variant: "control",
        add: ({ view }) => {
          const box = view.addMesh({
            geodetic: { ...CAMERA_TARGET, height: 75 },
            box: { width: 150, height: 150, depth: 150 },
          });
          object = box.ref.raw as Object3D | undefined;
          throw new Error("planted after adding a box");
        },
      });
      expect(problems).toEqual(["add: Error: planted after adding a box"]);
      expect(object).toBeDefined();
      expect(sceneOf(sweep.booted, object)).toBe("none");
    });

    it("reports an effect whose pass binds no program of its own", async () => {
      const { view } = sweep.booted;
      view.registerEffect("reusedProgramControl", ReusedProgramControlDesc);
      view.registerEffect(
        "reusedProgramControlSecond",
        ReusedProgramControlSecondDesc,
      );
      const adder = (key: string) => (booted: BootedView) => [
        booted.view.addEffect({ [key]: {} } as unknown as Parameters<
          typeof view.addEffect
        >[0]),
      ];
      const problems = await drawCase(
        sweep,
        {
          kind: "effect",
          key: "reusedProgramControl",
          variant: "control",
          // The first pass compiles the shared program before the baseline.
          setup: adder("reusedProgramControl"),
          add: adder("reusedProgramControlSecond"),
        },
        2_000,
      );
      expect(problems).toEqual([
        "bound no program the view did not bind without it",
        "its effect pass bound no program the view had not bound",
      ]);
    });

    it("reports a mesh that draws nothing", async () => {
      const problems = await drawCase(
        sweep,
        {
          kind: "mesh",
          key: "box",
          variant: "control",
          add: ({ view }) => [
            view.addMesh({
              geodetic: { ...CAMERA_TARGET, height: 75 },
              box: { width: 150, height: 150, depth: 150 },
              visible: false,
            }),
          ],
        },
        2_000,
      );
      expect(problems).toEqual([
        "bound no program the view did not bind without it",
      ]);
    });

    for (const c of CASES) {
      it(`${caseName(c)} draws without an error`, async () => {
        expect(await drawCase(sweep, c)).toEqual([]);
      });
    }

    /**
     * Known bug: the depthOfField effect throws `Cannot read properties of
     * null (reading 'elements')` every frame, so its case fails until that
     * is fixed.
     */
    it.fails(
      `${caseName(DEPTH_OF_FIELD_CASE)} draws without an error (bug: it throws reading 'elements' of null every frame)`,
      async () => {
        expect(await drawCase(sweep, DEPTH_OF_FIELD_CASE)).toEqual([]);
      },
    );

    // After the cases, which record what they compiled.
    it("compiles every ShaderMaterial the descriptors construct", async () => {
      const compiled = await sweep.sites.compiled();
      const problems = Object.entries(SHADER_MATERIAL_SITES).flatMap(
        ([file, sites]) => {
          const exempt = NOT_COMPILED_HERE[file] ?? [];
          const stale = exempt
            .filter((e) => sites.filter((s) => s.text === e.line).length !== 1)
            .map((e) => `${file}: no single site reads "${e.line}"`);
          const missing = sites
            .filter((site) => !exempt.some((e) => e.line === site.text))
            .filter(
              (site) =>
                !compiled.some(
                  (done) =>
                    done.file === file &&
                    (site.subclass
                      ? done.fn === `new ${site.subclass}`
                      : done.line === site.line),
                ),
            )
            .map((site) => `${file}:${site.line} not compiled: ${site.text}`);
          return [...stale, ...missing];
        },
      );
      expect(problems).toEqual([]);
    });

    // Last: a fault raised outside every case, booting or after one.
    it("raises no fault outside the cases", async () => {
      await frames(SETTLE_FRAMES);
      takeBetween(sweep);
      expect(sweep.between).toEqual([]);
    });
  },
);

/** The name of the scene `object` is in, among the view's pass scenes. */
function sceneOf(booted: BootedView, object: Object3D | undefined): string {
  let root = object;
  while (root?.parent) root = root.parent;
  const scenes = internals(booted.view).viewContext.scenes;
  return (
    Object.entries(scenes).find(([, scene]) => scene === root)?.[0] ?? "none"
  );
}

/** Reads one texel of `texture` as floats. */
function readTexel(
  renderer: WebGLRenderer,
  texture: Texture,
  x: number,
  y: number,
): number[] {
  const material = new ShaderMaterial({
    glslVersion: GLSL3,
    uniforms: { source: { value: texture }, at: { value: [x, y] } },
    vertexShader: /* glsl */ `
      void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform highp sampler2D source;
      uniform ivec2 at;
      out vec4 result;
      void main() { result = texelFetch(source, at, 0); }
    `,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  const target = new WebGLRenderTarget(1, 1, { type: FloatType });
  const previous = renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  renderer.render(new Scene().add(quad), new PerspectiveCamera());
  const texel = new Float32Array(4);
  renderer.readRenderTargetPixels(target, 0, 0, 1, 1, texel);
  renderer.setRenderTarget(previous);
  target.dispose();
  material.dispose();
  quad.geometry.dispose();
  return [...texel];
}

// A mesh that can take part in a selective effect draws in the opaque scene
// while no effect needs the G-buffer, moves to the MRT scene when one is
// added and writes its effect's bit where it covers the frame, and goes back
// when the effect is deleted.
describe("selective effect routing in a running view", () => {
  let booted: BootedView;

  beforeAll(async () => {
    booted = await bootView("reversed");
    booted.view.setCamera(CAMERA);
    await frames(5);
  }, BOOT_TIMEOUT_MS);

  afterAll(() => booted?.dispose());

  it("moves a box between the opaque and MRT scenes with its effect", async () => {
    const { view } = booted;
    const box = view.addMesh<BoxMeshDesc>({
      geodetic: { ...CAMERA_TARGET, height: 75 },
      box: { width: 300, height: 300, depth: 300 },
    });
    await frames(5);
    expect(sceneOf(booted, box.ref.raw)).toBe("opaque");

    const outline = view.addEffect({ selectiveOutline: {} });
    box.update({ effectIds: [outline.id] });
    await frames(5);
    expect(sceneOf(booted, box.ref.raw)).toBe("mrt");

    const ctx = internals(view).viewContext;
    const slot = ctx.selectiveEffectRegistry.getSlot(outline.id);
    expect(slot).toBeGreaterThanOrEqual(0);
    const renderer = internals(view)._renderer;
    const ids = internals(view).mrtPass.ref.effectIdsBuffer;
    expect(ids).toBeDefined();
    // The frame's center, which the box covers, and a corner, which it
    // does not.
    const center = Math.floor(VIEW_SIZE / 2);
    expect(readTexel(renderer, ids as Texture, center, center)[0]).toBe(
      1 << (slot as number),
    );
    expect(readTexel(renderer, ids as Texture, 0, VIEW_SIZE - 1)[0]).toBe(0);

    outline.delete();
    await frames(5);
    expect(sceneOf(booted, box.ref.raw)).toBe("opaque");
    box.delete();
  });
});
