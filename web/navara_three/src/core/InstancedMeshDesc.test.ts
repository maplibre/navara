import {
  BoxGeometry,
  Color as ThreeColor,
  Euler,
  Matrix4,
  Quaternion,
  Vector3,
  MeshBasicMaterial,
  Scene,
  ShaderLib,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import invariant from "tiny-invariant";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { Color } from "../Color";
import type ThreeView from "../index";
import { initTestEngine } from "../test-utils/engine";
import type { PickedFeature } from "../type";

import {
  InstancedMeshDesc,
  createInstancedMesh,
  type InstancedChildConfig,
  type InstancedMeshConfig,
  type InstancedMeshUpdate,
} from "./InstancedMeshDesc";
import type { MotionBinding, MotionTarget } from "./MotionDesc";
import type { ViewContext } from "./ViewContext";

// `BaseDesc` generates its id in the engine WASM.
beforeAll(initTestEngine);

type Child = InstancedChildConfig & { color?: Color };

class TestInstancedDesc
  extends InstancedMeshDesc<
    BoxGeometry,
    MeshBasicMaterial,
    InstancedMeshConfig & { children?: Child[] },
    InstancedMeshUpdate,
    Child
  >
  implements MotionTarget
{
  constructor(
    view: ThreeView,
    ctx: ViewContext,
    private config: InstancedMeshConfig & { children?: Child[] },
  ) {
    super(view, ctx, config);
  }
  protected getChildConfigs(): Child[] {
    return this.config.children ?? [];
  }
  protected createGeometry(): BoxGeometry {
    return new BoxGeometry(1, 1, 1);
  }
  protected createMaterial(): MeshBasicMaterial {
    return new MeshBasicMaterial();
  }
  protected getInstanceColor(config: Child): ThreeColor | undefined {
    return config.color ? new ThreeColor(config.color.raw) : undefined;
  }
  minimumPixelSize?: number;
  bindMotion(binding: MotionBinding | undefined): void {
    this.moveInstances(binding, {
      minimumPixelSize: this.minimumPixelSize,
      batchIds: () => [101, 102, 103],
    });
  }
}

const RED = new Color().setStyle("#ff0000");

function setup(
  children: Child[] = [{}, {}],
  transform: Pick<InstancedMeshConfig, "position" | "rotation" | "scale"> = {},
) {
  const resolvers = new Map<string, (b: number) => PickedFeature | undefined>();
  const ctx = {
    scenes: {
      opaque: new Scene(),
      transparent: new Scene(),
      mrt: new Scene(),
      skyEnvMap: new Scene(),
      draped: new Scene(),
    },
    emit: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    applyShadowMaterial: vi.fn(),
    registerPickableMesh: vi.fn(),
    selectiveEffectRegistry: { slotCount: 0, computeMask: () => 0 },
    _mrtPassRequired: false,
    registerPickResolver: vi.fn(
      (key: string, r: (b: number) => PickedFeature | undefined) =>
        resolvers.set(key, r),
    ),
    unregisterPickResolver: vi.fn((key: string) => resolvers.delete(key)),
    getRenderer: () => ({ properties: { get: () => ({}) } }),
  } as unknown as ViewContext;
  const view = { buffers: {} } as unknown as ThreeView;
  const desc = new TestInstancedDesc(view, ctx, { children, ...transform });
  desc.onCreate();
  const mesh = desc.raw;
  invariant(mesh, "created");
  return { desc, mesh, resolvers };
}

const binding: MotionBinding = {
  motionId: "motion",
  shader: {
    vertex:
      "bool nvr_motion(int o, out vec3 h, out vec3 l, out mat3 a) { h = vec3(0.0); l = vec3(0.0); a = mat3(1.0); return true; }",
    uniforms: { nvr_test: { value: 1 } },
    defines: { NVR_TEST: 1 },
    cacheKey: "test",
  },
  objects: Int32Array.from([4, 7, 9]),
  object: (i) => ({
    id: `o${i}`,
    properties: { i },
    color: i === 7 ? RED : undefined,
  }),
};

/** The vertex source the material compiles to now. */
function compile(material: MeshBasicMaterial): string {
  const shader = {
    vertexShader: ShaderLib.basic.vertexShader,
    fragmentShader: ShaderLib.basic.fragmentShader,
    uniforms: {},
    defines: {},
  } as unknown as WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as WebGLRenderer);
  return shader.vertexShader;
}

/** Takes `main()` out of the mesh's material, which a motion refuses. */
function breakShader(mesh: { material: unknown }): ReturnType<typeof vi.fn> {
  const hook = vi.fn((shader: WebGLProgramParametersWithUniforms) => {
    shader.vertexShader = shader.vertexShader.replace(
      "void main() {",
      "void nvr_main() {",
    );
  });
  (mesh.material as MeshBasicMaterial).onBeforeCompile = hook;
  return hook;
}

describe("createInstancedMesh", () => {
  it("places and colors one instance per child, with room for 64", () => {
    const children: Child[] = [
      { position: { x: 1, y: 2, z: 3 }, scale: { x: 2, y: 3, z: 4 } },
      {
        matrix: new Matrix4().makeTranslation(4, 5, 6),
        color: new Color().setStyle("#ff0000"),
      },
    ];
    const mesh = createInstancedMesh(
      new BoxGeometry(),
      new MeshBasicMaterial(),
      children,
      { color: (child) => child.color && new ThreeColor(child.color.raw) },
    );

    expect(mesh.count).toBe(2);
    expect(mesh.instanceMatrix.count).toBe(64);
    const matrix = new Matrix4();
    mesh.getMatrixAt(0, matrix);
    expect(matrix.elements).toEqual(
      new Matrix4().makeTranslation(1, 2, 3).scale(new Vector3(2, 3, 4))
        .elements,
    );
    mesh.getMatrixAt(1, matrix);
    expect(matrix.elements).toEqual(
      new Matrix4().makeTranslation(4, 5, 6).elements,
    );
    const color = new ThreeColor();
    mesh.getColorAt(0, color);
    expect(color.getHex()).toBe(0xffffff);
    mesh.getColorAt(1, color);
    expect(color.getHex()).toBe(0xff0000);
  });
});

describe("InstancedMeshDesc with its own composeInstanceMatrix", () => {
  /** Places every instance 10 m up, whatever its config says. */
  class LiftedDesc extends TestInstancedDesc {
    protected override composeInstanceMatrix(): Matrix4 {
      return new Matrix4().makeTranslation(0, 10, 0);
    }
  }

  it("places the instances it is created with, and those added later, by it", () => {
    const ctx = {
      scenes: { opaque: new Scene() },
      emit: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      selectiveEffectRegistry: { slotCount: 0, computeMask: () => 0 },
      _mrtPassRequired: false,
    } as unknown as ViewContext;
    const view = { buffers: {} } as unknown as ThreeView;
    const desc = new LiftedDesc(view, ctx, { children: [{}] });
    desc.onCreate();
    desc.add({});
    const mesh = desc.raw;
    invariant(mesh, "created");

    const lifted = new Matrix4().makeTranslation(0, 10, 0).elements;
    const matrix = new Matrix4();
    mesh.getMatrixAt(0, matrix);
    expect(matrix.elements).toEqual(lifted);
    mesh.getMatrixAt(1, matrix);
    expect(matrix.elements).toEqual(lifted);
  });
});

describe("InstancedMeshDesc checked by a motion", () => {
  it("checks nothing before its mesh exists; the bind checks it", () => {
    const ctx = { getRenderer: vi.fn() } as unknown as ViewContext;
    const desc = new TestInstancedDesc({} as ThreeView, ctx, {});
    expect(() => desc.checkMotion(binding)).not.toThrow();
    expect(ctx.getRenderer).not.toHaveBeenCalled();
  });

  it("throws for a binding its mesh cannot draw, naming the reason", () => {
    const { desc, mesh } = setup();
    breakShader(mesh);
    expect(() => desc.checkMotion(binding)).toThrow(/void main\(\) \{/);
  });

  it("does not check a binding again when the check before it passed", () => {
    const { desc, mesh } = setup();
    const hook = vi.spyOn(
      mesh.material as MeshBasicMaterial,
      "onBeforeCompile",
    );
    desc.checkMotion(binding);
    expect(hook).toHaveBeenCalledTimes(1);
    desc.bindMotion(binding);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(mesh.count).toBe(3);
  });

  it("logs a binding refused when moved, once, and draws its own instances", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { desc, mesh } = setup();
      breakShader(mesh);
      desc.bindMotion(binding);
      desc.bindMotion(binding);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toMatch(
        new RegExp(`Motion "motion" cannot move mesh "${desc.id}"`),
      );
      expect(desc.movedByMotion).toBe(false);
      expect(mesh.count).toBe(2);
      expect(mesh.customDepthMaterial).toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });
});

describe("InstancedMeshDesc let go after a bind that threw", () => {
  it("draws its own instances again", () => {
    const { desc, mesh } = setup();
    desc.bindMotion(binding);
    expect(mesh.count).toBe(3);
    const throwing: MotionBinding = {
      ...binding,
      object: () => {
        throw new Error("no object");
      },
    };
    expect(() => desc.bindMotion(throwing)).toThrow("no object");
    desc.bindMotion(undefined);
    expect(mesh.count).toBe(2);
    expect(desc.movedByMotion).toBe(false);
  });
});

describe("InstancedMeshDesc moved by a motion", () => {
  it("draws one instance per object, each following its object in every pass", () => {
    const { desc, mesh } = setup();
    desc.bindMotion(binding);

    expect(desc.count).toBe(3);
    expect(mesh.count).toBe(3);
    expect(
      Array.from(mesh.geometry.getAttribute("nvr_motionObject").array).slice(
        0,
        3,
      ),
    ).toEqual([4, 7, 9]);
    const color = new ThreeColor();
    mesh.getColorAt(1, color);
    expect(color.getHexString()).toBe("ff0000");
    expect(mesh.frustumCulled).toBe(false);
    invariant(mesh.customDepthMaterial, "depth material");

    for (const material of [mesh.material, mesh.customDepthMaterial]) {
      const vertex = compile(material as MeshBasicMaterial);
      expect(vertex).toContain("bool nvr_motion(int o");
      expect(vertex).toContain(
        "#define instanceMatrix nvr_motionInstanceMatrix",
      );
      expect(vertex).toContain("nvr_motionSetup())");
    }
  });

  it("resolves a pick of an instance into its object", () => {
    const { desc, resolvers } = setup();
    desc.bindMotion(binding);
    expect(resolvers.get(desc.id)?.(102)).toEqual({
      batchId: 102,
      featureId: "o7",
      properties: { i: 7 },
      layerId: desc.id,
    });
    expect(resolvers.get(desc.id)?.(5)).toBeUndefined();
  });

  it("places each instance by the mesh's position, rotation and scale in its object's frame", () => {
    const transform = {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: Math.PI / 2, z: 0 },
      scale: { x: 2, y: 3, z: 4 },
    };
    const { desc, mesh } = setup([{}, {}], transform);
    desc.bindMotion(binding);

    const expected = new Matrix4().compose(
      new Vector3(1, 2, 3),
      new Quaternion().setFromEuler(new Euler(0, Math.PI / 2, 0)),
      new Vector3(2, 3, 4),
    );
    const matrix = new Matrix4();
    for (let i = 0; i < 3; i++) {
      mesh.getMatrixAt(i, matrix);
      expect(matrix.elements).toEqual(
        expected.elements.map((v) => expect.closeTo(v, 12)),
      );
    }
  });

  it("draws every instance at its object's origin when the mesh has no transform", () => {
    const { desc, mesh } = setup();
    desc.bindMotion(binding);
    const matrix = new Matrix4();
    mesh.getMatrixAt(2, matrix);
    expect(matrix.equals(new Matrix4())).toBe(true);
  });

  it("follows an update of the mesh's position, rotation and scale while moved, keeping its picks", () => {
    const { desc, mesh, resolvers } = setup();
    desc.bindMotion(binding);
    desc.onUpdateConfig({ position: { x: 0, y: 5, z: 0 } });
    desc.onUpdateConfig({ scale: { x: 2, y: 2, z: 2 } });

    const matrix = new Matrix4();
    mesh.getMatrixAt(1, matrix);
    expect(
      matrix.equals(
        new Matrix4().compose(
          new Vector3(0, 5, 0),
          new Quaternion(),
          new Vector3(2, 2, 2),
        ),
      ),
    ).toBe(true);
    expect(mesh.count).toBe(3);
    expect(resolvers.get(desc.id)?.(102)?.featureId).toBe("o7");
  });

  it("colors an instance with its object's color, and leaves the others to the material", () => {
    const { desc, mesh } = setup();
    desc.bindMotion(binding);
    const color = new ThreeColor();
    mesh.getColorAt(0, color);
    expect(color.getHexString()).toBe("ffffff");
    mesh.getColorAt(1, color);
    expect(color.getHexString()).toBe("ff0000");
  });

  it("keeps instances the minimumPixelSize it is given across on screen", () => {
    const { desc, mesh } = setup();
    const uniformsOf = () => {
      const shader = {
        vertexShader: ShaderLib.basic.vertexShader,
        fragmentShader: ShaderLib.basic.fragmentShader,
        uniforms: {} as Record<string, { value: unknown }>,
        defines: {},
      };
      mesh.material.onBeforeCompile(
        shader as unknown as WebGLProgramParametersWithUniforms,
        {} as WebGLRenderer,
      );
      return shader.uniforms;
    };
    desc.bindMotion(binding);
    expect(uniformsOf().nvr_motionMinPixelSize.value).toBe(0);
    desc.minimumPixelSize = 12;
    desc.bindMotion(binding);
    expect(uniformsOf().nvr_motionMinPixelSize.value).toBe(12);
  });

  it("refuses the instance methods while moved", () => {
    const { desc } = setup();
    desc.bindMotion(binding);
    expect(() => desc.add({})).toThrow(/moved by motion "motion"/);
    expect(() => desc.replaceAll([])).toThrow(/moved by motion/);
    expect(() => desc.clear()).toThrow(/moved by motion/);
  });

  it("reuses the object index of its geometry when bound again", () => {
    const { desc, mesh } = setup();
    desc.bindMotion(binding);
    const index = mesh.geometry.getAttribute("nvr_motionObject");
    desc.bindMotion(undefined);
    desc.bindMotion(binding);
    expect(mesh.geometry.getAttribute("nvr_motionObject")).toBe(index);
  });

  it("draws its own children again, with the shader it had, once unbound", () => {
    const { desc, mesh, resolvers } = setup([{}, {}]);
    const before = compile(mesh.material);
    const key = mesh.material.customProgramCacheKey();

    desc.bindMotion(binding);
    desc.bindMotion(undefined);

    expect(desc.count).toBe(2);
    expect(mesh.customDepthMaterial).toBeUndefined();
    expect(mesh.frustumCulled).toBe(true);
    expect(compile(mesh.material)).toBe(before);
    expect(mesh.material.customProgramCacheKey()).toBe(key);
    expect(resolvers.has(desc.id)).toBe(false);
    expect(() => desc.add({})).not.toThrow();
  });

  it("keeps the motion's uniforms in the map of a program compiled while unbound", () => {
    // three reuses a cached program with the uniform map of the program
    // compiled last, so the unbound program's map serves a rebind too.
    const { desc, mesh } = setup();
    const uniformsOf = () => {
      const shader = {
        vertexShader: ShaderLib.basic.vertexShader,
        fragmentShader: ShaderLib.basic.fragmentShader,
        uniforms: {} as Record<string, { value: unknown }>,
        defines: {},
      };
      mesh.material.onBeforeCompile(
        shader as unknown as WebGLProgramParametersWithUniforms,
        {} as WebGLRenderer,
      );
      return shader.uniforms;
    };
    desc.bindMotion(binding);
    uniformsOf();
    desc.bindMotion(undefined);
    const unbound = uniformsOf();

    desc.bindMotion({
      ...binding,
      shader: { ...binding.shader, uniforms: { nvr_test: { value: 3 } } },
    });
    expect(unbound.nvr_test.value).toBe(3);
    expect(unbound.nvr_motionCameraHigh.value).toBeDefined();
    expect(unbound.nvr_motionRadius.value).toBeGreaterThan(0);
  });

  it("keeps instances added with add when a motion that never moved it lets go", () => {
    const { desc } = setup([{}]);
    desc.add({});
    desc.bindMotion(undefined);
    expect(desc.count).toBe(2);
  });

  it("reads a rebound motion's uniforms through the program it already compiled", () => {
    const { desc, mesh } = setup();
    desc.bindMotion(binding);
    const shader = {
      vertexShader: ShaderLib.basic.vertexShader,
      fragmentShader: ShaderLib.basic.fragmentShader,
      uniforms: {} as Record<string, { value: unknown }>,
      defines: {},
    };
    mesh.material.onBeforeCompile(
      shader as unknown as WebGLProgramParametersWithUniforms,
      {} as WebGLRenderer,
    );
    expect(shader.uniforms.nvr_test.value).toBe(1);

    desc.bindMotion({
      ...binding,
      shader: { ...binding.shader, uniforms: { nvr_test: { value: 2 } } },
    });
    expect(shader.uniforms.nvr_test.value).toBe(2);
  });
});
