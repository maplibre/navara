import {
  computeGBufferDefines,
  gbufferDefinesOfPass,
  initNavaraApi,
  PickableInstancedMeshWrapper,
  PickableMeshWrapper,
  resolveGBufferOptions,
  setupMaterialForDrape,
  shaderEnvOf,
  stampRenderDefines,
  type GBufferOptions,
  type MeshShaderCase,
  type MeshShaderCases,
  type ViewContext,
} from "@navaramap/three";
import {
  AmbientLight,
  BackSide,
  DataTexture,
  DirectionalLight,
  FrontSide,
  InstancedMesh,
  PerspectiveCamera,
  Scene,
  WebGLRenderer,
  type Material,
  type Object3D,
  type WebGLRendererParameters,
} from "three";

/**
 * The depth modes a view draws with: reversed by default, logarithmic where
 * `EXT_clip_control` is missing, standard when both are turned off.
 */
export const DEPTH_MODES = {
  reversed: { reversedDepthBuffer: true },
  logarithmic: { logarithmicDepthBuffer: true },
  standard: {},
} as const satisfies Record<string, WebGLRendererParameters>;

export type DepthModeName = keyof typeof DEPTH_MODES;

/**
 * G-buffers whose layouts move the outputs a G-buffer scene's material
 * declares: none of the optional buffers, the normal alone, and all of them.
 */
export const GBUFFER_LAYOUTS = {
  "no G-buffer": {},
  normal: { normal: true },
  "every buffer": {
    normal: true,
    selectiveEffect: true,
    emissive: true,
    shadow: true,
  },
} as const satisfies Record<string, GBufferOptions>;

export type GBufferLayoutName = keyof typeof GBUFFER_LAYOUTS;

/** A renderer that records what goes wrong while it draws. */
export type ShaderTarget = {
  renderer: WebGLRenderer;
  /** The info logs of the programs that failed to compile or link. */
  shaderErrors: string[];
  dispose(): void;
};

/**
 * A renderer in `mode`, created as a view creates its own, or `null` when
 * the browser cannot draw that mode (no WebGL2, or no reversed depth).
 */
export function createShaderTarget(mode: DepthModeName): ShaderTarget | null {
  const canvas = document.createElement("canvas");
  // A view's own request (ThreeView, three r187).
  const context = canvas.getContext("webgl2", {
    alpha: true,
    depth: true,
    stencil: true,
    antialias: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: "default",
    failIfMajorPerformanceCaveat: false,
  });
  if (!context) return null;
  const params: WebGLRendererParameters = DEPTH_MODES[mode];
  if (params.reversedDepthBuffer) {
    const extensions = context.getSupportedExtensions() ?? [];
    if (
      !extensions.includes("EXT_clip_control") ||
      !extensions.includes("EXT_color_buffer_float")
    ) {
      return null;
    }
  }
  const renderer = new WebGLRenderer({ ...params, canvas, context });
  renderer.setSize(4, 4, false);
  const shaderErrors: string[] = [];
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, program, vs, fs) => {
    shaderErrors.push(
      [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vs),
        gl.getShaderInfoLog(fs),
      ]
        .filter(Boolean)
        .join("\n")
        .trim(),
    );
  };
  return { renderer, shaderErrors, dispose: () => renderer.dispose() };
}

/**
 * One draw of a shader case: a configuration in one scene, G-buffer and
 * scene lighting.
 */
export type MeshShaderDraw<Config> = {
  /**
   * `"<case> in <pass key>"`, with the G-buffer layout in a G-buffer scene
   * and `"unlit scene"` when the view's `lit` is off.
   */
  name: string;
  case: MeshShaderCase<Config>;
  passKey: string;
  layout: GBufferOptions;
  /** The view's `lit`, in a scene whose materials the view stamps it on. */
  sceneLit: boolean;
};

/**
 * Every draw that `cases` covers: each case in each of its pass keys; in a
 * G-buffer scene under each of {@link GBUFFER_LAYOUTS} (a forward scene has
 * no G-buffer to vary); and, in a scene the view stamps its `lit` on, with
 * it on and off.
 */
export function meshShaderDraws<Config>(
  cases: MeshShaderCases<Config>,
): MeshShaderDraw<Config>[] {
  return cases.cases.flatMap((shaderCase) =>
    shaderCase.passKeys.flatMap((passKey) => {
      const gbuffer = gbufferDefinesOfPass(passKey, {});
      const layouts: [string | null, GBufferOptions][] = gbuffer
        ? Object.entries(GBUFFER_LAYOUTS)
        : [[null, {}]];
      const lighting = gbuffer === undefined ? [true] : [true, false];
      return layouts.flatMap(([layoutName, layout]) =>
        lighting.map((sceneLit) => ({
          name: [
            `${shaderCase.name} in ${passKey}`,
            layoutName,
            sceneLit ? null : "unlit scene",
          ]
            .filter(Boolean)
            .join(", "),
          case: shaderCase,
          passKey,
          layout,
          sceneLit,
        })),
      );
    }),
  );
}

/** One texel standing in for the globe's normal and depth a drape reads. */
function globeTextureStandIn(): DataTexture {
  const texture = new DataTexture(new Uint8Array(4), 1, 1);
  texture.needsUpdate = true;
  return texture;
}

/** Takes the context's pending errors; a lost context returns one, then none. */
function glErrors(gl: WebGLRenderingContext): number[] {
  const errors: number[] = [];
  for (let i = 0; i < 16; i++) {
    const error = gl.getError();
    if (error === gl.NO_ERROR) break;
    errors.push(error);
  }
  return errors;
}

function materialsOf(object: Object3D): Material[] {
  const materials = new Set<Material>();
  object.traverse((child) => {
    const material = (child as { material?: Material | Material[] }).material;
    if (Array.isArray(material)) material.forEach((m) => materials.add(m));
    else if (material) materials.add(material);
  });
  return [...materials];
}

/**
 * Builds `draw`'s case with `cases.build` (after loading the WASM module
 * geodetic math runs on, as a view does), wraps it when the case is
 * `pickable` (an `InstancedMesh` in a `PickableInstancedMeshWrapper`, anything
 * else in a `PickableMeshWrapper`), gives its materials what the view gives them
 * in that scene (three's built-in shaders with the G-buffer
 * outputs, the defines of the G-buffer layout and lighting, the drape in the
 * draped scene), and draws it once, synchronously, in a scene with a sun and
 * an ambient light (in the draped scene once per face, as the view does).
 * Returns what went wrong: a thrown error, a shader that failed to compile
 * or link, a WebGL error, or nothing drawn at all. Empty when the case drew
 * cleanly.
 *
 * `renderer.compile` compiles every material, the draw runs the code that
 * only runs as the view draws (`onBeforeRender`, the uniform uploads), and
 * every program is then used once, which makes three check its log.
 */
export async function drawMeshShaderCase<Config>(
  target: ShaderTarget,
  cases: MeshShaderCases<Config>,
  draw: MeshShaderDraw<Config>,
): Promise<string[]> {
  const { renderer, shaderErrors } = target;
  const gl = renderer.getContext();
  shaderErrors.length = 0;
  // Errors left by an earlier draw are not this one's.
  glErrors(gl);
  const problems: string[] = [];
  let object: Object3D | undefined;
  const globeNormal = globeTextureStandIn();
  const globeDepth = globeTextureStandIn();
  try {
    await initNavaraApi();
    const built = cases.build(draw.case.config, shaderEnvOf(renderer));
    object = built;
    if (draw.case.pickable) {
      // The wrapper adds the picking code to the materials it finds; of the
      // view's context it only takes a batch ID. An instanced mesh's is a
      // per-instance attribute, which only the instanced wrapper adds.
      const ctx = { genGlobalBatchId: () => 1 } as unknown as ViewContext;
      if (built instanceof InstancedMesh) {
        new PickableInstancedMeshWrapper(built, built.count, ctx);
      } else {
        new PickableMeshWrapper(built, ctx);
      }
    }
    const gbuffer = gbufferDefinesOfPass(
      draw.passKey,
      computeGBufferDefines(resolveGBufferOptions(draw.layout)),
    );
    for (const material of materialsOf(built)) {
      stampRenderDefines(material, { gbuffer, sceneLit: draw.sceneLit });
      if (draw.passKey === "draped") {
        setupMaterialForDrape(
          material,
          { value: globeNormal },
          { value: globeDepth },
        );
      }
    }
    const scene = new Scene();
    const sun = new DirectionalLight();
    sun.position.set(1, 1, 1);
    scene.add(sun, new AmbientLight(), built);
    const camera = new PerspectiveCamera(60, 1, 0.1, 1e8);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    // Drawn wherever it lies: what is out of view skips its draw code.
    built.traverse((child) => {
      child.frustumCulled = false;
    });
    // The view draws a draped mesh's front and back faces in turn
    // (DrapedMesh.process): the back faces with a program of their own.
    const materials = materialsOf(built);
    const sides = draw.passKey === "draped" ? [FrontSide, BackSide] : [null];
    for (const side of sides) {
      if (side !== null) {
        for (const material of materials) material.side = side;
      }
      renderer.compile(scene, camera);
      renderer.render(scene, camera);
      // A case that draws nothing (an empty fixture) runs no draw code.
      // three counts a draw call of zero vertices too, so count what was
      // drawn.
      const { triangles, lines, points } = renderer.info.render;
      if (triangles + lines + points === 0) {
        problems.push("drew nothing: no triangle, line or point was drawn");
      }
    }
    // three checks a program's log on its first use, which a draw skipped
    // for want of vertices never makes: use every program once.
    for (const program of renderer.info.programs ?? []) {
      program.getUniforms();
    }
  } catch (error) {
    problems.push(`threw: ${String(error)}`);
  }
  problems.push(...shaderErrors.map((log) => `shader: ${log}`));
  problems.push(...glErrors(gl).map((e) => `WebGL error 0x${e.toString(16)}`));
  if (object) {
    object.traverse((child) => {
      (child as { geometry?: { dispose(): void } }).geometry?.dispose();
    });
    for (const material of materialsOf(object)) material.dispose();
  }
  globeNormal.dispose();
  globeDepth.dispose();
  return problems;
}
