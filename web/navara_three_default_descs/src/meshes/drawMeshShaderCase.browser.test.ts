import type ThreeView from "@navaramap/three";
import {
  Color,
  InstancedMeshDesc,
  MeshDesc,
  createInstancedMesh,
  defineMeshShaderCases,
  shaderEnvOf,
  type InstanceLayout,
  type InstancedChildConfig,
  type InstancedMeshConfig,
  type InstancedMeshUpdate,
  type MeshConfig,
  type MeshUpdate,
  type ShaderEnv,
  type ViewContext,
} from "@navaramap/three";
import {
  DEPTH_MODES,
  createShaderTarget,
  drawMeshShaderCase,
  meshShaderDraws,
  type DepthModeName,
} from "@navaramap/three-testing/shaders";
import {
  BoxGeometry,
  Color as ThreeColor,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  ShaderMaterial,
  SphereGeometry,
  type Material,
} from "three";
import { afterAll, describe, expect, it } from "vitest";

// What `drawMeshShaderCase` from @navaramap/three-testing/shaders does for a
// custom descriptor, starting with the examples of the custom descriptor docs
// (docs/src/content/docs/three/Core/custom-desc.md, "Testing the Shaders" of
// a mesh descriptor, and of an instanced one with its "Implementation
// Example"), copied as written there with the descriptor's elided parts
// written out: keep the two the same.

// --- The docs example --------------------------------------------------

type MySphereOptions = { radius?: number };

// What the descriptor draws, from its options and the view's depth mode
export function createMySphere(options: MySphereOptions, env: ShaderEnv) {
  const material = new ShaderMaterial({
    defines: env.reversedDepthBuffer ? { MY_REVERSED_DEPTH: 1 } : {},
    vertexShader: /* glsl */ `
      void main() {
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      void main() {
        gl_FragColor = vec4(1.0);
      }`,
  });
  return new Mesh(new SphereGeometry(options.radius ?? 1), material);
}

type MySphereConfig = MeshConfig & { mySphere?: MySphereOptions };

export class MySphereMeshDesc extends MeshDesc<
  MySphereConfig,
  MeshUpdate,
  Mesh
> {
  private config: MySphereConfig;

  constructor(view: ThreeView, ctx: ViewContext, config: MySphereConfig) {
    super(view, ctx, config);
    this.config = config;
  }

  createMesh() {
    return createMySphere(
      this.config.mySphere ?? {},
      shaderEnvOf(this.ctx.getRenderer()),
    );
  }
}

export const MY_SPHERE_SHADER_CASES = defineMeshShaderCases<MySphereOptions>({
  desc: MySphereMeshDesc,
  build: (options, env) => createMySphere(options, env),
  cases: [{ name: "default", config: {}, passKeys: ["opaque"] }],
});

// --- The instanced docs example ----------------------------------------

// Per-instance configuration
type MyBoxChild = InstancedChildConfig & {
  color?: Color;
};

// Descriptor configuration
type MyBoxesConfig = InstancedMeshConfig & {
  boxes?: { children?: MyBoxChild[] };
};
type MyBoxesUpdate = InstancedMeshUpdate & {
  boxes?: { children?: MyBoxChild[] };
};

// What the hooks below return, as functions a test calls too
export const createMyBoxesGeometry = () => new BoxGeometry(1, 1, 1);
export const createMyBoxesMaterial = () => new MeshStandardMaterial();
export const MY_BOXES_LAYOUT = {
  color: (config: MyBoxChild) =>
    config.color ? new ThreeColor(config.color.raw) : undefined,
} satisfies InstanceLayout<MyBoxChild>;

export class MyBoxesDesc extends InstancedMeshDesc<
  BoxGeometry,
  MeshStandardMaterial,
  MyBoxesConfig,
  MyBoxesUpdate,
  MyBoxChild
> {
  private config: MyBoxesConfig;

  constructor(view: ThreeView, ctx: ViewContext, config: MyBoxesConfig) {
    super(view, ctx, config);
    this.config = config;
  }

  createGeometry() {
    return createMyBoxesGeometry();
  }

  createMaterial() {
    return createMyBoxesMaterial();
  }

  getChildConfigs(): MyBoxChild[] {
    return this.config.boxes?.children ?? [];
  }

  getInstanceColor(config: MyBoxChild): ThreeColor | undefined {
    return MY_BOXES_LAYOUT.color(config);
  }
}

export const MY_BOXES_SHADER_CASES = defineMeshShaderCases<MyBoxesConfig>({
  desc: MyBoxesDesc,
  // What createMesh() builds from the hooks above
  build: (config) =>
    createInstancedMesh(
      createMyBoxesGeometry(),
      createMyBoxesMaterial(),
      config.boxes?.children ?? [],
      MY_BOXES_LAYOUT,
    ),
  cases: [
    {
      name: "default",
      config: { boxes: { children: [{}] } },
      passKeys: ["opaque"],
    },
  ],
});

describe.each(Object.keys(DEPTH_MODES) as DepthModeName[])(
  "%s depth",
  (mode) => {
    // null where the browser cannot draw this depth mode
    const target = createShaderTarget(mode);
    afterAll(() => target?.dispose());

    it.skipIf(!target).each(meshShaderDraws(MY_SPHERE_SHADER_CASES))(
      "$name",
      async (draw) => {
        if (!target) return;
        const problems = await drawMeshShaderCase(
          target,
          MY_SPHERE_SHADER_CASES,
          draw,
        );
        expect(problems).toEqual([]);
      },
    );

    it.skipIf(!target).each(meshShaderDraws(MY_BOXES_SHADER_CASES))(
      "my boxes: $name",
      async (draw) => {
        if (!target) return;
        const problems = await drawMeshShaderCase(
          target,
          MY_BOXES_SHADER_CASES,
          draw,
        );
        expect(problems).toEqual([]);
      },
    );
  },
);

// --- What the helper gives a case, as a view would ---------------------

describe("drawMeshShaderCase", () => {
  const target = createShaderTarget("standard");
  afterAll(() => target?.dispose());

  it("lists every case in a lit and an unlit scene where the view stamps the scene's lighting", () => {
    const draws = meshShaderDraws(
      defineMeshShaderCases({
        desc: MySphereMeshDesc,
        build: () => new Mesh(),
        cases: [
          {
            name: "plane",
            config: {},
            passKeys: ["mrt", "opaque", "skyEnvMap"],
          },
        ],
      }),
    );
    expect(draws.map((draw) => draw.name)).toEqual([
      "plane in mrt, no G-buffer",
      "plane in mrt, no G-buffer, unlit scene",
      "plane in mrt, normal",
      "plane in mrt, normal, unlit scene",
      "plane in mrt, every buffer",
      "plane in mrt, every buffer, unlit scene",
      "plane in opaque",
      "plane in opaque, unlit scene",
      "plane in skyEnvMap",
    ]);
  });

  it.skipIf(!target)(
    "compiles a three.js built-in material with the G-buffer outputs and lighting the view adds",
    async () => {
      if (!target) return;
      const compiled: { fragmentShader: string; defines: object }[] = [];
      const cases = defineMeshShaderCases({
        desc: MySphereMeshDesc,
        build: () => {
          const material = new MeshBasicMaterial();
          material.onBeforeCompile = (shader) => {
            compiled.push({
              fragmentShader: shader.fragmentShader,
              defines: { ...shader.defines },
            });
          };
          return new Mesh(new PlaneGeometry(), material);
        },
        cases: [{ name: "plane", config: {}, passKeys: ["mrt"] }],
      });
      const unlit = meshShaderDraws(cases).find((draw) =>
        draw.name.endsWith("every buffer, unlit scene"),
      );
      expect(unlit).toBeDefined();
      if (!unlit) return;

      expect(await drawMeshShaderCase(target, cases, unlit)).toEqual([]);
      expect(compiled).toHaveLength(1);
      expect(compiled[0].fragmentShader).toContain("NVR_UNLIT_SCENE");
      expect(compiled[0].defines).toMatchObject({
        NVR_UNLIT_SCENE: 1,
        USE_GBUFFER_EMISSIVE: 1,
      });
    },
  );

  it.skipIf(!target)(
    "reports a draped material whose shader the view cannot drape",
    async () => {
      if (!target) return;
      const draped: Material[] = [];
      const cases = defineMeshShaderCases({
        desc: MySphereMeshDesc,
        // No `#include <logdepthbuf_vertex>` for the drape to anchor on.
        build: (options: MySphereOptions, env) => {
          const mesh = createMySphere(options, env);
          draped.push(mesh.material);
          return mesh;
        },
        cases: [{ name: "sphere", config: {}, passKeys: ["draped"] }],
      });
      const unreported: string[] = [];
      for (const draw of meshShaderDraws(cases)) {
        const problems = await drawMeshShaderCase(target, cases, draw);
        if (
          !problems.some((problem) =>
            problem.includes(
              "A draped material must include logdepthbuf_vertex",
            ),
          )
        ) {
          unreported.push(draw.name);
        }
      }
      expect(unreported).toEqual([]);
      expect(draped).toHaveLength(6);
    },
  );

  it.skipIf(!target)(
    "compiles a draped material for its back faces too, as the view draws both",
    async () => {
      if (!target) return;
      const flipSided: boolean[] = [];
      const cases = defineMeshShaderCases({
        desc: MySphereMeshDesc,
        build: () => {
          const material = new MeshBasicMaterial();
          // three hands its program parameters to onBeforeCompile.
          material.onBeforeCompile = (parameters) => {
            flipSided.push(
              (parameters as unknown as { flipSided: boolean }).flipSided,
            );
          };
          return new Mesh(new PlaneGeometry(), material);
        },
        cases: [{ name: "plane", config: {}, passKeys: ["draped"] }],
      });
      const [first] = meshShaderDraws(cases);
      expect(await drawMeshShaderCase(target, cases, first)).toEqual([]);
      expect(flipSided).toEqual([false, true]);
    },
  );

  it.skipIf(!target)(
    "compiles a pickable case with the picking code the view's wrapper adds",
    async () => {
      if (!target) return;
      // Declares a uniform the picking code declares too: only a shader with
      // the picking code fails to compile.
      const build = () =>
        new Mesh(
          new PlaneGeometry(),
          new ShaderMaterial({
            vertexShader: /* glsl */ `
              void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
              }`,
            fragmentShader: /* glsl */ `
              uniform float nvr_uPickable;
              void main() {
                gl_FragColor = vec4(nvr_uPickable);
              }`,
          }),
        );
      const cases = defineMeshShaderCases({
        desc: MySphereMeshDesc,
        build,
        cases: [
          { name: "plain", config: {}, passKeys: ["opaque"] },
          {
            name: "pickable",
            config: {},
            passKeys: ["opaque"],
            pickable: true,
          },
        ],
      });
      const problems: Record<string, string[]> = {};
      for (const draw of meshShaderDraws(cases)) {
        problems[draw.name] = await drawMeshShaderCase(target, cases, draw);
      }
      // Using the program that failed also leaves a WebGL error.
      const redefined = expect.arrayContaining([
        expect.stringMatching(/^shader: .*'nvr_uPickable' : redefinition/s),
      ]);
      expect(problems).toEqual({
        "plain in opaque": [],
        "plain in opaque, unlit scene": [],
        "pickable in opaque": redefined,
        "pickable in opaque, unlit scene": redefined,
      });
    },
  );

  it.skipIf(!target)(
    "compiles a pickable InstancedMesh with the picking code of the view's instanced wrapper",
    async () => {
      if (!target) return;
      // Declares the varying only the instanced picking code declares: a
      // shader fails to compile with that code, and with no other.
      const build = () => {
        const material = new MeshBasicMaterial();
        material.onBeforeCompile = (shader) => {
          shader.fragmentShader = shader.fragmentShader.replace(
            "void main() {",
            "varying float nvr_vBatchId;\nvoid main() {",
          );
        };
        const mesh = new InstancedMesh(new PlaneGeometry(), material, 1);
        mesh.setMatrixAt(0, new Matrix4());
        return mesh;
      };
      const cases = defineMeshShaderCases({
        desc: MySphereMeshDesc,
        build,
        cases: [
          { name: "plain", config: {}, passKeys: ["opaque"] },
          {
            name: "pickable",
            config: {},
            passKeys: ["opaque"],
            pickable: true,
          },
        ],
      });
      const problems: Record<string, string[]> = {};
      for (const draw of meshShaderDraws(cases)) {
        problems[draw.name] = await drawMeshShaderCase(target, cases, draw);
      }
      // Using the program that failed also leaves a WebGL error.
      const redefined = expect.arrayContaining([
        expect.stringMatching(/^shader: .*'nvr_vBatchId' : redefinition/s),
      ]);
      expect(problems).toEqual({
        "plain in opaque": [],
        "plain in opaque, unlit scene": [],
        "pickable in opaque": redefined,
        "pickable in opaque, unlit scene": redefined,
      });
    },
  );

  it.skipIf(!target)(
    "draws a three.js built-in material in the draped scene cleanly",
    async () => {
      if (!target) return;
      const cases = defineMeshShaderCases({
        desc: MySphereMeshDesc,
        build: () => new Mesh(new PlaneGeometry(), new MeshBasicMaterial()),
        cases: [{ name: "plane", config: {}, passKeys: ["draped"] }],
      });
      const problems: Record<string, string[]> = {};
      const clean: Record<string, string[]> = {};
      for (const draw of meshShaderDraws(cases)) {
        problems[draw.name] = await drawMeshShaderCase(target, cases, draw);
        clean[draw.name] = [];
      }
      expect(problems).toEqual(clean);
    },
  );
});
