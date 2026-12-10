import type ThreeView from "@navaramap/three";
import type { MotionBinding, ViewContext } from "@navaramap/three";
import {
  AnimationClip,
  BoxGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  VectorKeyframeTrack,
} from "three";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { InstancedGltfModelMeshDesc } from "./InstancedGltfModelMeshDesc";

/** What the stubbed `applyInstanceMotion` was last called with. */
const motion = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  undone: 0,
}));
/** The scene the stubbed loader returns. */
const loaded = vi.hoisted(() => ({
  gltf: undefined as unknown,
}));

// Importing the real @navaramap/three touches WASM at module load. The base
// class is stubbed down to what the desc calls, and the motion helper to a
// recorder: its shader and flags are tested with the helper itself.
vi.mock("@navaramap/three", () => {
  class MeshDesc {
    readonly id = "gltf-test";
    protected _instance?: unknown;
    constructor(
      protected view: unknown,
      protected ctx: unknown,
      _config: unknown,
    ) {}
    get raw() {
      return this._instance;
    }
    onCreate() {
      this._instance = (
        this as unknown as { createMesh(): unknown }
      ).createMesh();
    }
    emit() {}
    onUpdateConfig() {}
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
    gltfModels: {
      url: "model.glb",
      children: [{ position: { x: 100, y: 0, z: 0 } }],
      motionInstance: { scale: { x: 2, y: 2, z: 2 } },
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
  });

  it("writes one matrix per node a frame while a clip plays, none per instance", async () => {
    const { desc, parts, b } = await setup();
    desc.bindMotion(binding);
    expect(motion.options?.modelMatrixIsLocal).toBe(true);
    expect(parts).toHaveLength(2);
    // Each instance holds the template alone.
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
