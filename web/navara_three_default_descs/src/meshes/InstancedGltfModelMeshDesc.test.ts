import type ThreeView from "@navaramap/three";
import type { Color, MotionBinding, ViewContext } from "@navaramap/three";
import {
  AnimationClip,
  Bone,
  BoxGeometry,
  BufferAttribute,
  Euler,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  Skeleton,
  SkinnedMesh,
  Vector3,
  VectorKeyframeTrack,
  type Material,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  InstancedGltfModelMeshDesc,
  type InstancedModelsDescription,
} from "./InstancedGltfModelMeshDesc";

/** What the stubbed `applyInstanceMotion` was last called with. */
const motion = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  /** Each `applyInstanceMotion` call's meshes and objects. */
  binds: [] as { meshes: unknown[]; objects: Int32Array }[],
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
    applyLit() {}
    onUpdateConfig(updates: Transform) {
      this.setTransform(updates);
    }
    destroyed = false;
    onDestroy() {
      this.destroyed = true;
    }
  }
  return {
    Color: class Color {
      readonly raw = 0;
    },
    MeshDesc,
    PickableMultiInstancedMeshWrapper: class {
      static next = 1;
      batchIds: number[];
      constructor(_root: unknown, _meshes: unknown, count: number) {
        this.batchIds = this.replaceAll(count);
      }
      syncMeshes() {}
      replaceAll(count: number) {
        this.batchIds = Array.from(
          { length: count },
          () => (this.constructor as unknown as { next: number }).next++,
        );
        return this.batchIds;
      }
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
      meshes: unknown[],
      binding: { objects: Int32Array },
      options: Record<string, unknown>,
    ) => {
      motion.options = options;
      motion.binds.push({ meshes, objects: binding.objects });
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

function context(): ViewContext {
  return {
    applyShadowMaterial: vi.fn(),
    removeShadowMaterial: vi.fn(),
    registerPickableMesh: vi.fn(),
    unregisterPickableMesh: vi.fn(),
    registerPickResolver: vi.fn(),
    unregisterPickResolver: vi.fn(),
  } as unknown as ViewContext;
}

async function setup<
  M extends { scene: Group; animations: AnimationClip[] } = ReturnType<
    typeof model
  >,
>(
  gltfModels: Partial<InstancedModelsDescription> = {},
  m: M = model() as never,
) {
  loaded.gltf = m;
  const desc = new InstancedGltfModelMeshDesc({} as ThreeView, context(), {
    scale: { x: 2, y: 2, z: 2 },
    gltfModels: {
      url: "model.glb",
      children: [{ position: { x: 100, y: 0, z: 0 } }],
      animationActiveClip: "move",
      animationAutoPlay: true,
      ...gltfModels,
    },
  });
  desc.onCreate();
  await vi.waitFor(() => expect(desc.animationClips).toEqual(["move"]));
  const parts = (desc.raw?.children ?? []).filter(
    (child): child is InstancedMesh => child instanceof InstancedMesh,
  );
  return { desc, parts, ...m };
}

/** Matrix of instance `i` of `mesh`. */
function instance(mesh: InstancedMesh, i: number): Matrix4 {
  const out = new Matrix4();
  mesh.getMatrixAt(i, out);
  return out;
}

/** A model of one skinned box whose bone the clip moves along +X over 1 s. */
function skinnedModel() {
  const geometry = new BoxGeometry();
  const count = geometry.getAttribute("position").count;
  geometry.setAttribute(
    "skinIndex",
    new BufferAttribute(new Uint16Array(count * 4), 4),
  );
  geometry.setAttribute(
    "skinWeight",
    new BufferAttribute(
      Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 1)),
      4,
    ),
  );
  const body = new SkinnedMesh(geometry, new MeshBasicMaterial());
  body.name = "body";
  const bone = new Bone();
  bone.name = "bone";
  body.add(bone);
  body.bind(new Skeleton([bone]));
  const scene = new Group();
  scene.add(body);
  const clip = new AnimationClip("move", 1, [
    new VectorKeyframeTrack("bone.position", [0, 1], [0, 0, 0, 10, 0, 0]),
  ]);
  return { scene, animations: [clip], body };
}

describe("InstancedGltfModelMeshDesc moved by a motion", () => {
  beforeEach(() => {
    motion.options = undefined;
    motion.binds = [];
    motion.undone = 0;
    motion.checks = [];
    motion.refusal = undefined;
    motion.checkedVertex = [];
  });

  it("checks meshes of their own, without the anchor projection of its children", async () => {
    const { desc, parts } = await setup();
    const own = parts[0].material as Material;
    const ownKey = own.customProgramCacheKey();
    desc.checkMotion(binding);
    expect(motion.checks).toHaveLength(1);
    const checked = motion.checks[0].meshes as InstancedMesh[];
    expect(checked).toHaveLength(2);
    for (const mesh of checked) {
      expect(parts).not.toContain(mesh);
      expect(mesh.material).not.toBe(own);
    }
    for (const vertex of motion.checkedVertex) {
      expect(vertex).toContain("#include <project_vertex>");
    }
    // The check leaves the children drawing at the anchor.
    expect(own.customProgramCacheKey()).toBe(ownKey);
  });

  it("checks its meshes once for a binding the motion checked, and names itself", async () => {
    const { desc } = await setup();
    desc.checkMotion(binding);
    expect(motion.checks).toHaveLength(1);
    desc.bindMotion(binding);
    expect(motion.checks).toHaveLength(1);
    expect(motion.options?.label).toBe(desc.id);
  });

  it("reports a refusal found after the motion checked and keeps drawing its children", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { desc, parts } = await setup();
      motion.refusal = "- no";
      desc.bindMotion(binding);
      expect(error).toHaveBeenCalledWith(
        `Motion "motion" cannot move mesh "${desc.id}":\n- no`,
      );
      expect(desc.movedByMotion).toBe(false);
      expect(parts[0].visible).toBe(true);
      expect(parts[0].count).toBe(1);
      expect(motion.binds).toHaveLength(0);
    } finally {
      error.mockRestore();
    }
  });

  it("checks nothing before the model loads; the bind after the load checks it", async () => {
    loaded.gltf = model();
    const desc = new InstancedGltfModelMeshDesc({} as ThreeView, context(), {
      gltfModels: { url: "model.glb" },
    });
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

  it("hides its children while moved and draws them again when let go, after a bind that threw too", async () => {
    const { desc, parts } = await setup();
    desc.bindMotion(binding);
    expect(desc.movedByMotion).toBe(true);
    expect(desc.count).toBe(3);
    for (const part of parts) expect(part.visible).toBe(false);
    const throwing: MotionBinding = {
      ...binding,
      object: () => {
        throw new Error("no object");
      },
    };
    expect(() => desc.bindMotion(throwing)).toThrow("no object");
    for (const part of parts) expect(part.visible).toBe(true);
    desc.bindMotion(undefined);
    expect(parts[0].visible).toBe(true);
    expect(parts[0].count).toBe(1);
    expect(desc.movedByMotion).toBe(false);
  });

  it("draws children updated while moved once let go", async () => {
    const { desc, parts } = await setup();
    desc.bindMotion(binding);
    desc.onUpdateConfig({
      gltfModels: { children: [{}, {}] },
    });
    expect(parts[0].count).toBe(1);
    desc.bindMotion(undefined);
    expect(parts[0].count).toBe(2);
  });

  it("draws one model per object, each placed by the mesh's own transform, and follows the nodes without writing instances", async () => {
    const { desc, b } = await setup();
    desc.bindMotion(binding);
    expect(motion.options?.modelMatrixIsLocal).toBe(true);
    expect(motion.binds).toHaveLength(1);
    const meshes = motion.binds[0].meshes as InstancedMesh[];
    expect(Array.from(motion.binds[0].objects)).toEqual([0, 1, 2]);
    // Each instance holds the mesh's own scale alone.
    const template = new Matrix4().makeScale(2, 2, 2);
    for (const mesh of meshes) {
      expect(mesh.count).toBe(3);
      for (let i = 0; i < 3; i++) {
        expect(instance(mesh, i).equals(template)).toBe(true);
      }
    }

    const writes = meshes.map((mesh) => vi.spyOn(mesh, "setMatrixAt"));
    desc.update(0);
    desc.update(500);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    // Node b of the copy is halfway along its track; the source stays.
    const [meshA, meshB] = meshes;
    expect(meshB.matrixWorld.elements[12]).toBeCloseTo(5);
    expect(meshA.matrixWorld.elements[13]).toBeCloseTo(1);
    expect(b.position.x).toBe(0);
  });

  it("follows an update of the mesh's position, rotation and scale while moved, in place", async () => {
    const { desc } = await setup();
    desc.bindMotion(binding);
    const parts = motion.binds[0].meshes as InstancedMesh[];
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
    expect(motion.binds).toHaveLength(1);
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

  it("splits the objects into motionPhases groups, each a share of the cycle ahead", async () => {
    const { desc } = await setup({ motionPhases: 2 });
    desc.bindMotion(binding);
    expect(motion.binds.map((bind) => Array.from(bind.objects))).toEqual([
      [0, 2],
      [1],
    ]);
    desc.update(0);
    desc.update(100);
    // Node b moves 10 per second: group 0 at 0.1 s, group 1 at 0.6 s.
    const [groupA, groupB] = motion.binds.map(
      (bind) => (bind.meshes as InstancedMesh[])[1].matrixWorld.elements[12],
    );
    expect(groupA).toBeCloseTo(1);
    expect(groupB).toBeCloseTo(6);
  });

  it("starts every group at the clip's start when it does not loop", async () => {
    const { desc } = await setup({ motionPhases: 2, animationLoop: false });
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(100);
    const [groupA, groupB] = motion.binds.map(
      (bind) => (bind.meshes as InstancedMesh[])[1].matrixWorld.elements[12],
    );
    expect(groupA).toBeCloseTo(1);
    expect(groupB).toBeCloseTo(1);
  });

  it("binds again with the groups motionPhases asks for when it changes", async () => {
    const { desc } = await setup();
    desc.bindMotion(binding);
    desc.onUpdateConfig({ gltfModels: { motionPhases: 3 } });
    expect(motion.undone).toBe(1);
    expect(motion.binds.slice(1).map((bind) => bind.objects.length)).toEqual([
      1, 1, 1,
    ]);
  });

  it("moves a skinned model, its meshes drawn with the skin of their copy", async () => {
    const { desc } = await setup({}, skinnedModel());
    desc.checkMotion(binding);
    desc.bindMotion(binding);
    const [mesh] = motion.binds[0].meshes as InstancedMesh[];
    const skin = (
      motion.options?.skin as (mesh: InstancedMesh) => SkinnedMesh | undefined
    )(mesh);
    expect(skin).toBeInstanceOf(SkinnedMesh);
    expect(skin?.geometry.getAttribute("skinIndex")).toBe(
      mesh.geometry.getAttribute("skinIndex"),
    );
    desc.update(0);
    desc.update(500);
    // The copy's skeleton is posed and updated for the frame.
    expect(skin?.skeleton.bones[0].position.x).toBeCloseTo(5);
    expect(skin?.skeleton.boneMatrices?.[12]).toBeCloseTo(5);
  });

  it("warns once about a clip that moves the model over a cycle", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { desc } = await setup();
      desc.bindMotion(binding);
      desc.bindMotion(binding);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(
        /clip "move" moves the model 10\.00/,
      );
    } finally {
      warn.mockRestore();
    }
  });

  /** Node b's x in each group's meshes, as bound last. */
  const groupXs = () =>
    motion.binds
      .slice(-(motion.binds.length - motion.undone))
      .map(
        (bind) => (bind.meshes as InstancedMesh[])[1].matrixWorld.elements[12],
      );

  it("makes groups added later with the speed, loop and shadows in force", async () => {
    const { desc } = await setup({ castShadow: true });
    desc.bindMotion(binding);
    desc.onUpdateConfig({
      gltfModels: { animationSpeed: 0, castShadow: false },
    });
    desc.onUpdateConfig({ gltfModels: { motionPhases: 3 } });
    desc.update(0);
    const before = groupXs();
    desc.update(300);
    // Every group holds still, the new ones included.
    expect(groupXs()).toEqual(before);
    for (const bind of motion.binds.slice(1)) {
      for (const mesh of bind.meshes as InstancedMesh[]) {
        expect(mesh.castShadow).toBe(false);
      }
    }
  });

  it("hides the groups from drawing and picking while the mesh is hidden", async () => {
    const { desc } = await setup({ motionPhases: 2 });
    desc.bindMotion(binding);
    const roots = motion.binds.map(
      (bind) => (bind.meshes as InstancedMesh[])[0].parent,
    );
    for (const root of roots) expect(root?.visible).toBe(true);
    (desc as unknown as { shown: boolean }).shown = false;
    desc.onUpdateConfig({ visible: false });
    for (const root of roots) expect(root?.visible).toBe(false);
    // Bound again while hidden, they stay hidden.
    desc.onUpdateConfig({ gltfModels: { minimumPixelSize: 2 } });
    for (const bind of motion.binds.slice(2)) {
      expect((bind.meshes as InstancedMesh[])[0].parent?.visible).toBe(false);
    }
  });

  it("draws an earlier bind's tinted instances untinted when the new objects have no color", async () => {
    const { desc } = await setup();
    const red = { raw: 0xff0000 } as unknown as Color;
    desc.bindMotion({
      ...binding,
      object: (i) => ({ id: i, properties: {}, color: red }),
    });
    const [mesh] = motion.binds[0].meshes as InstancedMesh[];
    expect(mesh.instanceColor?.getX(0)).toBe(1);
    expect(mesh.instanceColor?.getY(0)).toBe(0);
    desc.bindMotion(binding);
    expect(mesh.instanceColor?.getY(0)).toBe(1);
  });

  it("keeps the clip's time when bound again, the groups at their new phases", async () => {
    const { desc } = await setup({ motionPhases: 2 });
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(300);
    expect(groupXs()).toEqual([expect.closeTo(3), expect.closeTo(8)]);
    desc.onUpdateConfig({ gltfModels: { motionPhases: 4 } });
    // Group 0 stays at 0.3 s; the others follow a quarter of a cycle apart.
    expect(groupXs()).toEqual([
      expect.closeTo(3),
      expect.closeTo(5.5),
      expect.closeTo(8),
    ]);
  });

  it("does not play again a clip that does not loop and has ended", async () => {
    const { desc } = await setup({ animationLoop: false });
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(1500);
    const emit = vi.spyOn(desc, "emit");
    desc.onUpdateConfig({ gltfModels: { minimumPixelSize: 2 } });
    emit.mockClear();
    desc.update(1600);
    expect(emit).not.toHaveBeenCalledWith("needsUpdate");
  });

  it("phases the groups once the clip loops", async () => {
    const { desc } = await setup({ motionPhases: 2, animationLoop: false });
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(100);
    expect(groupXs()).toEqual([expect.closeTo(1), expect.closeTo(1)]);
    desc.onUpdateConfig({ gltfModels: { animationLoop: true } });
    desc.update(200);
    expect(groupXs()).toEqual([expect.closeTo(2), expect.closeTo(7)]);
  });

  it("does not start a clip the user did not play when its children come back", async () => {
    const { desc } = await setup(
      { animationAutoPlay: false, motionPhases: 1 },
      skinnedModel(),
    );
    desc.bindMotion(binding);
    desc.onUpdateConfig({ gltfModels: { children: [{}] } });
    desc.bindMotion(undefined);
    desc.bindMotion(binding);
    const emit = vi.spyOn(desc, "emit");
    desc.update(0);
    expect(emit).not.toHaveBeenCalledWith("needsUpdate");
  });

  it("frees the skeletons' bone textures when destroyed", async () => {
    const { desc } = await setup({}, skinnedModel());
    desc.bindMotion(binding);
    const skin = (
      motion.options?.skin as (mesh: InstancedMesh) => SkinnedMesh | undefined
    )((motion.binds[0].meshes as InstancedMesh[])[0]);
    if (!skin) throw new Error("the mesh has no skin");
    const dispose = vi.spyOn(skin.skeleton, "dispose");
    desc.onDestroy();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["up, the model climbing", [0, 10, 0], [0, 0, 0], 1],
    ["one node one way and the other back", [10, 0, 0], [-10, 1, 0], 0],
  ])(
    "warns about a clip whose animated nodes move %s, by their mean",
    async (_, b, a, warnings) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const m = model();
        m.animations = [
          new AnimationClip("move", 1, [
            new VectorKeyframeTrack("b.position", [0, 1], [0, 0, 0, ...b]),
            new VectorKeyframeTrack("a.position", [0, 1], [0, 1, 0, ...a]),
          ]),
        ];
        const { desc } = await setup({}, m);
        desc.bindMotion(binding);
        expect(warn).toHaveBeenCalledTimes(warnings);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("starts every group over when bound after the motion let go of a clip that does not loop", async () => {
    const { desc } = await setup({ animationLoop: false });
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(1500);
    desc.bindMotion(undefined);
    desc.onUpdateConfig({ gltfModels: { motionPhases: 3 } });
    desc.bindMotion(binding);
    desc.update(2000);
    desc.update(2100);
    // Every group plays from the start, group 0 included.
    expect(groupXs()).toEqual([
      expect.closeTo(1),
      expect.closeTo(1),
      expect.closeTo(1),
    ]);
  });

  it("plays a clip whose tracks name nodes without names by their uuid", async () => {
    const m = model();
    m.b.name = "";
    m.animations = [
      new AnimationClip("move", 1, [
        new VectorKeyframeTrack(
          `${m.b.uuid}.position`,
          [0, 1],
          [0, 0, 0, 10, 0, 0],
        ),
      ]),
    ];
    const { desc } = await setup({}, m);
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(500);
    expect(groupXs()).toEqual([expect.closeTo(5)]);
  });

  it("gives the batch ids in the order of the bound objects", async () => {
    loaded.gltf = model();
    const desc = new InstancedGltfModelMeshDesc({} as ThreeView, context(), {
      gltfModels: { url: "model.glb", motionPhases: 2 },
      pickable: true,
    });
    desc.onCreate();
    await vi.waitFor(() => expect(desc.animationClips).toEqual(["move"]));
    desc.bindMotion(binding);
    // Objects 0 and 2 are in group 0, made first; object 1 in group 1.
    const [a, b, c] = desc.batchIds;
    expect(desc.batchIds).toHaveLength(3);
    expect(c).toBe(a + 1);
    expect(b).toBeGreaterThan(c);
  });

  it("keeps the pose a stopped clip left when bound again", async () => {
    const { desc } = await setup();
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(300);
    desc.stopAnimation();
    desc.update(400);
    desc.onUpdateConfig({ gltfModels: { minimumPixelSize: 2 } });
    expect(groupXs()).toEqual([expect.closeTo(3)]);
  });

  it("gives groups made while a clip is stopped the pose it stopped in", async () => {
    const { desc } = await setup();
    desc.bindMotion(binding);
    desc.update(0);
    desc.update(300);
    desc.stopAnimation();
    desc.onUpdateConfig({ gltfModels: { motionPhases: 3 } });
    expect(groupXs()).toEqual([
      expect.closeTo(3),
      expect.closeTo(3),
      expect.closeTo(3),
    ]);
  });

  it("applies lit to the loaded model's materials", async () => {
    loaded.gltf = model();
    const desc = new InstancedGltfModelMeshDesc({} as ThreeView, context(), {
      gltfModels: { url: "model.glb" },
    });
    const applyLit = vi.spyOn(
      desc as unknown as { applyLit(): void },
      "applyLit",
    );
    desc.onCreate();
    await vi.waitFor(() => expect(desc.animationClips).toEqual(["move"]));
    expect(applyLit).toHaveBeenCalled();
  });

  it("warns once when no object holds a number in motionPhaseProperty", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const m = model();
      m.animations[0].tracks[0].values.fill(0);
      const { desc } = await setup(
        { motionPhases: 4, motionPhaseProperty: "phase" },
        m,
      );
      desc.bindMotion(binding);
      desc.bindMotion(binding);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(
        /no object has a number in property "phase"/,
      );
      warn.mockClear();
      desc.bindMotion({
        ...binding,
        object: (i) => ({ id: i, properties: { phase: i / 3 } }),
      });
      desc.onUpdateConfig({ gltfModels: { motionPhaseProperty: "step" } });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("frees the copies' geometries and materials when destroyed", async () => {
    const { desc } = await setup({ motionPhases: 2 });
    desc.bindMotion(binding);
    const meshes = motion.binds.flatMap(
      (bind) => bind.meshes as InstancedMesh[],
    );
    const disposed = vi.fn();
    for (const mesh of meshes) {
      mesh.geometry.addEventListener("dispose", disposed);
      (mesh.material as Material).addEventListener("dispose", disposed);
    }
    desc.onDestroy();
    expect(motion.undone).toBe(2);
    // Two geometries per group and one material each group shares.
    expect(disposed).toHaveBeenCalledTimes(4 + 2);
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

describe("an InstancedGltfModelMeshDesc deleted while its model loads", () => {
  it.each([
    ["a skinned model", skinnedModel],
    ["a model without a skin", model],
  ])(
    "leaves %s it loads afterwards out of the shadows, and frees it",
    async (_, make) => {
      const m = make();
      loaded.gltf = m;
      const ctx = context();
      const desc = new InstancedGltfModelMeshDesc({} as ThreeView, ctx, {
        gltfModels: { url: "model.glb" },
      });
      const disposed = vi.fn();
      m.scene.traverse((o) => {
        if (o instanceof Mesh) {
          (o.material as Material).addEventListener("dispose", disposed);
        }
      });
      desc.onCreate();
      desc.onDestroy();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(ctx.applyShadowMaterial).not.toHaveBeenCalled();
      expect(desc.animationClips).toEqual([]);
      expect(disposed).toHaveBeenCalled();
    },
  );
});
