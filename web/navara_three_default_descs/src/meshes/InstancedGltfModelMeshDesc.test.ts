import type ThreeView from "@navaramap/three";
import type { MotionBinding, ViewContext } from "@navaramap/three";
import {
  AnimationClip,
  BoxGeometry,
  Euler,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  Vector3,
  VectorKeyframeTrack,
  type Material,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InstancedGltfModelMeshDesc } from "./InstancedGltfModelMeshDesc";

/** What the stubbed `applyInstanceMotion` was last called with. */
const motion = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  undone: 0,
  /** Each `checkInstanceMotion` call's meshes. */
  checks: [] as { meshes: unknown[] }[],
  /** What the stubbed check throws, while set. */
  refusal: undefined as string | undefined,
  /** The vertex shader each checked mesh's material compiles to during the check. */
  checkedVertex: [] as string[],
}));
/** The scene the stubbed loader returns. */
const loaded = vi.hoisted(() => ({
  gltf: undefined as unknown,
}));

// Importing the real @navaramap/three touches WASM at module load. The base
// class is stubbed down to what the desc calls, and the motion helper to a
// recorder: its shader and flags are tested with the helper itself.
vi.mock("@navaramap/three", async () => {
  const three = await import("three");
  type XYZ = { x: number; y: number; z: number };
  type Transform = { position?: XYZ; rotation?: XYZ; scale?: XYZ };
  class MeshDesc {
    readonly id = "gltf-test";
    protected _instance?: unknown;
    position?: XYZ;
    rotation?: XYZ;
    scale?: XYZ;
    constructor(
      protected view: unknown,
      protected ctx: unknown,
      config: Transform,
    ) {
      this.setTransform(config);
    }
    private setTransform(config: Transform) {
      if (config.position) this.position = config.position;
      if (config.rotation) this.rotation = config.rotation;
      if (config.scale) this.scale = config.scale;
    }
    protected composeLocalTransform() {
      const { position: p, rotation: r, scale: s } = this;
      return new three.Matrix4().compose(
        new three.Vector3(p?.x ?? 0, p?.y ?? 0, p?.z ?? 0),
        new three.Quaternion().setFromEuler(
          new three.Euler(r?.x ?? 0, r?.y ?? 0, r?.z ?? 0),
        ),
        new three.Vector3(s?.x ?? 1, s?.y ?? 1, s?.z ?? 1),
      );
    }
    get raw() {
      return this._instance;
    }
    /** Set by the tests; the real `BaseDesc` sets it from `update({ visible })`. */
    shown = true;
    get visible() {
      return this.shown;
    }
    onCreate() {
      this._instance = (
        this as unknown as { createMesh(): unknown }
      ).createMesh();
    }
    emit() {}
    onUpdateConfig(updates: Transform) {
      this.setTransform(updates);
    }
    onDestroy() {}
  }
  return {
    Color: class Color {
      readonly raw = 0;
    },
    MeshDesc,
    PickableMultiInstancedMeshWrapper: class {
      readonly batchIds: number[] = [];
    },
    createReplacer: (source: string) => {
      const r = {
        source,
        replace(a: string, b: string) {
          r.source = r.source.replace(a, b);
          return r;
        },
      };
      return r;
    },
    encodePositionRTE: () => {},
    setupRTEBeforeRender: () => () => {},
    RTE_ONE_UNIFORM: { value: 1 },
    checkInstanceMotion: (
      _ctx: unknown,
      meshes: unknown[],
      _binding: unknown,
    ) => {
      motion.checks.push({ meshes });
      for (const mesh of meshes as { material: Material }[]) {
        const shader = {
          vertexShader:
            "#include <common>\nvoid main() {\n#include <worldpos_vertex>\n#include <project_vertex>\n}",
          uniforms: {},
        } as unknown as WebGLProgramParametersWithUniforms;
        mesh.material.onBeforeCompile(shader, {} as WebGLRenderer);
        motion.checkedVertex.push(shader.vertexShader);
      }
      if (motion.refusal) throw new Error(motion.refusal);
    },
    applyInstanceMotion: (
      _meshes: unknown,
      _binding: unknown,
      options: Record<string, unknown>,
    ) => {
      motion.options = options;
      return () => {
        motion.undone++;
      };
    },
    createGltfLoader: () => ({
      loadAsync: async () => loaded.gltf,
    }),
  };
});

/** A model of two nodes; the clip moves node `b` along +X over 1 s. */
function model() {
  const scene = new Group();
  const material = new MeshBasicMaterial();
  const a = new Mesh(new BoxGeometry(), material);
  a.name = "a";
  a.position.set(0, 1, 0);
  const b = new Mesh(new BoxGeometry(), material);
  b.name = "b";
  scene.add(a, b);
  const clip = new AnimationClip("move", 1, [
    new VectorKeyframeTrack("b.position", [0, 1], [0, 0, 0, 10, 0, 0]),
  ]);
  return { scene, animations: [clip], a, b };
}

const binding: MotionBinding = {
  motionId: "motion",
  shader: { vertex: "", uniforms: {}, defines: {}, cacheKey: "test" },
  objects: Int32Array.from([0, 1, 2]),
  object: (i) => ({ id: `o${i}`, properties: {} }),
};

async function setup() {
  const m = model();
  loaded.gltf = m;
  const ctx = {
    applyShadowMaterial: vi.fn(),
    registerPickableMesh: vi.fn(),
    registerPickResolver: vi.fn(),
    unregisterPickResolver: vi.fn(),
  } as unknown as ViewContext;
  const desc = new InstancedGltfModelMeshDesc({} as ThreeView, ctx, {
    scale: { x: 2, y: 2, z: 2 },
    gltfModels: {
      url: "model.glb",
      children: [{ position: { x: 100, y: 0, z: 0 } }],
      animationActiveClip: "move",
      animationAutoPlay: true,
    },
  });
  desc.onCreate();
  await vi.waitFor(() => expect(desc.animationClips).toEqual(["move"]));
  const parts = (desc.raw?.children ?? []) as InstancedMesh[];
  return { desc, parts, ...m };
}

/** Matrix of instance `i` of `mesh`. */
function instance(mesh: InstancedMesh, i: number): Matrix4 {
  const out = new Matrix4();
  mesh.getMatrixAt(i, out);
  return out;
}

describe("InstancedGltfModelMeshDesc moved by a motion", () => {
  beforeEach(() => {
    motion.options = undefined;
    motion.undone = 0;
    motion.checks = [];
    motion.refusal = undefined;
    motion.checkedVertex = [];
  });

  it("checks the shader it compiles while moved, without its own anchor projection", async () => {
    const { desc, parts } = await setup();
    const own = parts[0].material as Material;
    const ownKey = own.customProgramCacheKey();
    desc.checkMotion(binding);
    expect(motion.checkedVertex.length).toBeGreaterThan(0);
    for (const vertex of motion.checkedVertex) {
      expect(vertex).toContain("#include <project_vertex>");
    }
    // The check leaves the model drawing at its anchor.
    expect(own.customProgramCacheKey()).toBe(ownKey);
  });

  it("checks its meshes once for a binding the motion checked, and names itself", async () => {
    const { desc, parts } = await setup();
    desc.checkMotion(binding);
    expect(motion.checks).toHaveLength(1);
    expect(motion.checks[0].meshes).toEqual(parts);
    desc.bindMotion(binding);
    expect(motion.checks).toHaveLength(1);
    expect(motion.options?.label).toBe(desc.id);
  });

  it("reports a refusal found after the motion checked and keeps its own instances", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { desc, parts } = await setup();
      motion.refusal = "- no";
      desc.bindMotion(binding);
      expect(error).toHaveBeenCalledWith(
        `Motion "motion" cannot move mesh "${desc.id}":\n- no`,
      );
      expect(desc.movedByMotion).toBe(false);
      expect(parts[0].count).toBe(1);
      expect(motion.options).toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });

  it("checks nothing before the model loads; the bind after the load checks it", async () => {
    loaded.gltf = model();
    const desc = new InstancedGltfModelMeshDesc(
      {} as ThreeView,
      {
        applyShadowMaterial: vi.fn(),
        registerPickableMesh: vi.fn(),
        registerPickResolver: vi.fn(),
        unregisterPickResolver: vi.fn(),
      } as unknown as ViewContext,
      { gltfModels: { url: "model.glb" } },
    );
    desc.checkMotion(binding);
    expect(motion.checks).toHaveLength(0);
  });

  it("logs a refusal once while the same motion binds it again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { desc } = await setup();
      motion.refusal = "- no";
      desc.bindMotion(binding);
      desc.bindMotion(binding);
      expect(error).toHaveBeenCalledTimes(1);
      expect(motion.checks).toHaveLength(2);
    } finally {
      error.mockRestore();
    }
  });

  it("draws its children again when let go after a bind that threw", async () => {
    const { desc, parts } = await setup();
    desc.bindMotion(binding);
    expect(parts[0].count).toBe(3);
    const throwing: MotionBinding = {
      ...binding,
      object: () => {
        throw new Error("no object");
      },
    };
    expect(() => desc.bindMotion(throwing)).toThrow("no object");
    desc.bindMotion(undefined);
    expect(parts[0].count).toBe(1);
    expect(desc.movedByMotion).toBe(false);
  });

  it("refuses a model with skinned meshes", async () => {
    const { desc } = await setup();
    (desc as unknown as { hasSkinned: boolean }).hasSkinned = true;
    expect(() => desc.checkMotion(binding)).toThrow(/skinned meshes/);
  });

  it("writes one matrix per node a frame while a clip plays, none per instance", async () => {
    const { desc, parts, b } = await setup();
    desc.bindMotion(binding);
    expect(motion.options?.modelMatrixIsLocal).toBe(true);
    expect(parts).toHaveLength(2);
    // Each instance holds the mesh's own scale alone.
    const template = new Matrix4().makeScale(2, 2, 2);
    for (const part of parts) {
      expect(part.count).toBe(3);
      for (let i = 0; i < 3; i++) {
        expect(instance(part, i).equals(template)).toBe(true);
      }
    }

    const writes = parts.map((p) => vi.spyOn(p, "setMatrixAt"));
    desc.update(0);
    desc.update(500);
    for (const w of writes) expect(w).not.toHaveBeenCalled();
    // Node b is halfway along its track; each part's matrix is its node's.
    const [partA, partB] = parts;
    expect(partB.matrixWorld.equals(b.matrixWorld)).toBe(true);
    expect(partB.matrixWorld.elements[12]).toBeCloseTo(5);
    expect(partA.matrixWorld.elements[13]).toBeCloseTo(1);
  });

  it("follows an update of the mesh's position, rotation and scale while moved", async () => {
    const { desc, parts } = await setup();
    desc.bindMotion(binding);
    desc.onUpdateConfig({
      position: { x: 0, y: 3, z: 0 },
      rotation: { x: 0, y: Math.PI, z: 0 },
    });
    const want = new Matrix4().compose(
      new Vector3(0, 3, 0),
      new Quaternion().setFromEuler(new Euler(0, Math.PI, 0)),
      new Vector3(2, 2, 2),
    );
    for (const part of parts) {
      expect(part.count).toBe(3);
      for (let i = 0; i < 3; i++) {
        expect(instance(part, i).elements).toEqual(
          want.elements.map((v) => expect.closeTo(v, 12)),
        );
      }
    }
    expect(motion.undone).toBe(0);
  });

  it("writes each instance as its child times its node once a motion lets go", async () => {
    const { desc, parts, a } = await setup();
    desc.bindMotion(binding);
    desc.bindMotion(undefined);
    expect(motion.undone).toBe(1);
    const [partA] = parts;
    expect(partA.count).toBe(1);
    const want = new Matrix4()
      .makeTranslation(100, 0, 0)
      .multiply(a.matrixWorld);
    expect(instance(partA, 0).equals(want)).toBe(true);

    desc.update(0);
    desc.update(500);
    // The child's matrix still follows the node through its instances.
    expect(instance(partA, 0).equals(want)).toBe(true);
  });
});

describe("the frames a playing clip asks for", () => {
  /** How many of the `update(time)` calls at `times` asked for a frame. */
  const requests = (desc: InstancedGltfModelMeshDesc, times: number[]) => {
    const emit = vi.spyOn(desc, "emit");
    for (const time of times) desc.update(time);
    const count = emit.mock.calls.filter(([e]) => e === "needsUpdate").length;
    emit.mockRestore();
    return count;
  };

  it("asks for the next frame on every frame while a clip plays, the first included", async () => {
    const { desc } = await setup();
    expect(requests(desc, [0, 100, 200])).toBe(3);
  });

  it("asks for none at speed 0, and the clip holds", async () => {
    const { desc, b } = await setup();
    desc.update(0);
    desc.update(200);
    expect(b.position.x).toBeCloseTo(2);
    desc.onUpdateConfig({ gltfModels: { animationSpeed: 0 } });
    expect(requests(desc, [300, 400])).toBe(0);
    expect(b.position.x).toBeCloseTo(2);
  });

  it("asks for none while hidden, and for frames again once shown", async () => {
    const { desc } = await setup();
    const shown = desc as unknown as { shown: boolean };
    shown.shown = false;
    expect(requests(desc, [0, 100])).toBe(0);
    shown.shown = true;
    expect(requests(desc, [200, 300])).toBe(2);
  });

  it("keeps a hidden clip's time on the frames the view renders", async () => {
    const { desc, b } = await setup();
    (desc as unknown as { shown: boolean }).shown = false;
    desc.update(0);
    desc.update(100);
    desc.update(200);
    expect(b.position.x).toBeCloseTo(2);
  });

  it("asks for a frame when a clip is played or stopped", async () => {
    const { desc } = await setup();
    const emit = vi.spyOn(desc, "emit");
    desc.stopAnimation();
    desc.playAnimation("move");
    expect(emit.mock.calls.filter(([e]) => e === "needsUpdate")).toHaveLength(
      2,
    );
  });

  it("stops asking once a clip that does not loop has ended", async () => {
    const { desc } = await setup();
    desc.onUpdateConfig({ gltfModels: { animationLoop: false } });
    expect(requests(desc, [0, 500])).toBe(2);
    expect(requests(desc, [1200, 1300])).toBe(0);
  });

  it("does not advance a clip by the time of frames it did not ask for", async () => {
    const { desc, b } = await setup();
    desc.update(0);
    desc.update(200);
    desc.onUpdateConfig({ gltfModels: { animationSpeed: 0 } });
    desc.update(300);
    // Played again after 4.95 s the view did not render.
    desc.onUpdateConfig({ gltfModels: { animationSpeed: 1 } });
    desc.update(5250);
    expect(b.position.x).toBeCloseTo(2);
    desc.update(5350);
    expect(b.position.x).toBeCloseTo(3);
  });
});
