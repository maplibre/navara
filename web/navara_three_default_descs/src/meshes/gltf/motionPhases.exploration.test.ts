/**
 * State exploration of a glTF mesh moved in phase groups: random sequences of
 * what an app can do (frames, binds of new objects, the motion letting go,
 * `motionPhases`, play and stop, `animationLoop`, `animationSpeed`,
 * `visible`, `children`, a rebind by `minimumPixelSize`) drive the real
 * `InstancedGltfModelMeshDesc` and `MotionPhases`. `applyInstanceMotion` is
 * stood in for by a recorder: its shader work is tested with the helper.
 *
 * The model's clip moves node `b` 10 units along +X over 1 s, so the clip
 * time a group draws is its node's x / 10.
 *
 * Rules checked after every step:
 * - drawsOneWay: while bound, the groups draw every object once (the
 *   objects in turn, group k from object k) and the `children` are hidden;
 *   unbound, no group draws and the `children` show the last `children`
 *   given. A group root is shown only while bound and visible.
 * - phased: while a looping clip plays, group k's clip time is group 0's
 *   plus k / motionPhases of the cycle.
 * - together: while a clip that does not loop plays, every group draws the
 *   same clip time.
 * - heldWhileStopped: while the clip is stopped, a group drawn before and
 *   after a step keeps its pose, and a group a step starts drawing takes
 *   group 0's pose.
 * - timeKept: a rebind while bound and playing leaves group 0's clip time
 *   where it was.
 *
 * Faults planted by hand (2026-12-17), each failing the PR seed:
 * - `setLoop` without `align`: together.
 * - `copyPose` skipped: heldWhileStopped.
 * - `align` that takes group 0's time as 0, starting every rebind over:
 *   timeKept.
 * - `setShown` that leaves the roots shown: drawsOneWay.
 *
 * Found by it and fixed: a loop toggled or a clip played left the groups'
 * poses for the next frame to set (together).
 *
 * Run deeper with `FC_NUM_RUNS=2000 FC_SEED=<n>`.
 */
import type ThreeView from "@navaramap/three";
import type { MotionBinding, ViewContext } from "@navaramap/three";
import fc from "fast-check";
import {
  AnimationClip,
  BoxGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  VectorKeyframeTrack,
} from "three";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { InstancedGltfModelMeshDesc } from "../InstancedGltfModelMeshDesc";

const PR_SEED = 20261217;

// The package's types leave Node out; vitest runs these tests in Node.
declare const process: { env: Record<string, string | undefined> };

/** The binds of the stubbed `applyInstanceMotion`, each marked once undone. */
const motion = vi.hoisted(() => ({
  binds: [] as {
    meshes: InstancedMesh[];
    objects: Int32Array;
    undone: boolean;
  }[],
}));
const loaded = vi.hoisted(() => ({ gltf: undefined as unknown }));

vi.mock("@navaramap/three", async () => {
  const { Matrix4 } = await import("three");
  class MeshDesc {
    readonly id = "gltf-explore";
    protected _instance?: unknown;
    constructor(
      protected view: unknown,
      protected ctx: unknown,
      _config: unknown,
    ) {}
    get raw() {
      return this._instance;
    }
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
    /** The mesh has no transform of its own here. */
    protected composeLocalTransform() {
      return new Matrix4();
    }
    onUpdateConfig() {}
    onDestroy() {}
  }
  return {
    Color: class Color {
      readonly raw = 0;
    },
    MeshDesc,
    PickableMultiInstancedMeshWrapper: class {
      batchIds: number[] = [];
      syncMeshes() {}
      replaceAll() {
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
    checkInstanceMotion: () => {},
    applyInstanceMotion: (
      meshes: InstancedMesh[],
      binding: { objects: Int32Array },
    ) => {
      const bind = { meshes, objects: binding.objects, undone: false };
      motion.binds.push(bind);
      return () => {
        bind.undone = true;
      };
    },
    createGltfLoader: () => ({ loadAsync: async () => loaded.gltf }),
  };
});

type Action =
  | { kind: "Frame"; ms: number }
  | { kind: "Bind"; n: number }
  | { kind: "Unbind" }
  | { kind: "Phases"; k: number }
  | { kind: "Play" }
  | { kind: "Stop" }
  | { kind: "Loop"; loop: boolean }
  | { kind: "Speed"; speed: number }
  | { kind: "Visible"; visible: boolean }
  | { kind: "Children"; n: number }
  | { kind: "Resize" }
  /** Stops the clip, then adds two groups (at most 5): rare as two steps. */
  | { kind: "StopAndGrow" };

const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("Frame" as const),
      ms: fc.constantFrom(16, 100, 400),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("Bind" as const),
      n: fc.integer({ min: 1, max: 6 }),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "Unbind" as const }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("Phases" as const),
      k: fc.integer({ min: 1, max: 5 }),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "Play" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "Stop" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Loop" as const),
      loop: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Speed" as const),
      speed: fc.constantFrom(0, 1, 2),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Visible" as const),
      visible: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("Children" as const),
      n: fc.integer({ min: 0, max: 3 }),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "Resize" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "StopAndGrow" as const }) },
);

/** Two nodes; the clip moves node `b` from x 0 to 10 over 1 s. */
function model() {
  const scene = new Group();
  const material = new MeshBasicMaterial();
  const a = new Mesh(new BoxGeometry(), material);
  a.name = "a";
  const b = new Mesh(new BoxGeometry(), material);
  b.name = "b";
  scene.add(a, b);
  const clip = new AnimationClip("move", 1, [
    new VectorKeyframeTrack("b.position", [0, 1], [0, 0, 0, 10, 0, 0]),
  ]);
  return { scene, animations: [clip] };
}

const bindingOf = (n: number): MotionBinding => ({
  motionId: "motion",
  shader: { vertex: "", uniforms: {}, defines: {}, cacheKey: "test" },
  objects: Int32Array.from({ length: n }, (_, i) => i),
  object: (i) => ({ id: `o${i}`, properties: {} }),
});

/** The groups drawing now: group k (from its first object) to its bind. */
const drawing = () =>
  new Map(
    motion.binds
      .filter((bind) => !bind.undone)
      .map((bind) => [bind.objects[0], bind] as const),
  );

/** The clip time a group draws, from node b's x. */
const clipTime = (bind: { meshes: InstancedMesh[] }) =>
  bind.meshes[1].matrixWorld.elements[12] / 10;

/** Distance between two clip times on the cycle. */
const onCycle = (a: number, b: number) => {
  const d = (((a - b) % 1) + 1) % 1;
  return Math.min(d, 1 - d);
};

/** Cases that reached each state, for the reachability check. */
const reached = new Map<string, number>();
const reach = (state: string, seen: Set<string>) => {
  if (seen.has(state)) return;
  seen.add(state);
  reached.set(state, (reached.get(state) ?? 0) + 1);
};

let warn: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => warn.mockRestore());

async function run(actions: Action[]): Promise<void> {
  motion.binds = [];
  loaded.gltf = model();
  const desc = new InstancedGltfModelMeshDesc(
    {} as ThreeView,
    {
      applyShadowMaterial: () => {},
      removeShadowMaterial: () => {},
      registerPickableMesh: () => {},
      unregisterPickableMesh: () => {},
      registerPickResolver: () => {},
      unregisterPickResolver: () => {},
    } as unknown as ViewContext,
    {
      gltfModels: {
        url: "model.glb",
        children: [{}],
        animationActiveClip: "move",
        animationAutoPlay: true,
      },
    },
  );
  desc.onCreate();
  await vi.waitFor(() => expect(desc.animationClips).toEqual(["move"]));
  const own = (desc.raw?.children ?? []).filter(
    (child): child is InstancedMesh => child instanceof InstancedMesh,
  );

  const seen = new Set<string>();
  let n = 0;
  let k = 1;
  let loop = true;
  let playing = true;
  let visible = true;
  let children = 1;
  let time = 0;
  let wasBound = false;

  for (const [step, a] of actions.entries()) {
    const before = drawing();
    const timesBefore = new Map(
      [...before].map(([g, bind]) => [g, clipTime(bind)]),
    );
    const bound = n > 0;
    const rebind =
      bound &&
      (a.kind === "Bind" || a.kind === "Phases" || a.kind === "Resize");
    switch (a.kind) {
      case "Frame":
        time += a.ms;
        desc.update(time);
        break;
      case "Bind":
        if (!bound && wasBound) reach("boundAgainAfterLetGo", seen);
        n = a.n;
        wasBound = true;
        desc.bindMotion(bindingOf(n));
        break;
      case "Unbind":
        n = 0;
        desc.bindMotion(undefined);
        break;
      case "Phases":
        if (!playing && bound && a.k > k)
          reach("groupsAddedWhileStopped", seen);
        k = a.k;
        desc.onUpdateConfig({ gltfModels: { motionPhases: k } });
        break;
      case "Play":
        playing = true;
        desc.playAnimation("move");
        break;
      case "Stop":
        playing = false;
        desc.stopAnimation();
        break;
      case "Loop":
        if (playing && bound && loop !== a.loop) {
          reach("loopToggledWhilePlaying", seen);
        }
        loop = a.loop;
        desc.onUpdateConfig({ gltfModels: { animationLoop: loop } });
        break;
      case "Speed":
        desc.onUpdateConfig({ gltfModels: { animationSpeed: a.speed } });
        break;
      case "Visible":
        visible = a.visible;
        (desc as unknown as { shown: boolean }).shown = visible;
        desc.onUpdateConfig({ visible });
        if (bound && !visible) reach("hiddenWhileBound", seen);
        break;
      case "Children":
        children = a.n;
        desc.onUpdateConfig({
          gltfModels: {
            children: Array.from({ length: children }, () => ({})),
          },
        });
        break;
      case "Resize":
        desc.onUpdateConfig({ gltfModels: { minimumPixelSize: step } });
        break;
      case "StopAndGrow":
        playing = false;
        desc.stopAnimation();
        if (bound && k < 5) reach("groupsAddedWhileStopped", seen);
        k = Math.min(k + 2, 5);
        desc.onUpdateConfig({ gltfModels: { motionPhases: k } });
        break;
    }

    const now = drawing();
    const where = `after step ${step} ${JSON.stringify(a)}`;
    const groups = Math.min(k, n);

    // drawsOneWay
    expect(now.size, `drawsOneWay: groups ${where}`).toBe(groups);
    for (const [g, bind] of now) {
      const want = Array.from({ length: n }, (_, i) => i).filter(
        (i) => i % k === g,
      );
      expect(Array.from(bind.objects), `drawsOneWay: objects ${where}`).toEqual(
        want,
      );
      for (const mesh of bind.meshes) {
        expect(mesh.count, `drawsOneWay: count ${where}`).toBe(want.length);
      }
      expect(
        bind.meshes[0].parent?.visible,
        `drawsOneWay: root shown ${where}`,
      ).toBe(visible);
    }
    for (const mesh of own) {
      expect(mesh.visible, `drawsOneWay: children hidden ${where}`).toBe(
        n === 0,
      );
      if (n === 0) {
        expect(mesh.count, `drawsOneWay: children ${where}`).toBe(children);
      }
    }
    if (n === 0) continue;

    const zero = now.get(0);
    expect(zero, `drawsOneWay: group 0 ${where}`).toBeDefined();
    if (!zero) continue;
    const t0 = clipTime(zero);
    if (playing && loop) {
      if (groups >= 3) reach("phasedThreeOrMore", seen);
      for (const [g, bind] of now) {
        expect(
          onCycle(clipTime(bind), t0 + g / k),
          `phased: group ${g} of ${k} ${where}`,
        ).toBeLessThan(1e-6);
      }
    }
    if (playing && !loop) {
      for (const [g, bind] of now) {
        expect(
          Math.abs(clipTime(bind) - t0),
          `together: group ${g} ${where}`,
        ).toBeLessThan(1e-6);
      }
    }
    if (!playing && a.kind !== "Play") {
      for (const [g, bind] of now) {
        const was = timesBefore.get(g);
        if (was === undefined) {
          expect(
            Math.abs(clipTime(bind) - t0),
            `heldWhileStopped: group ${g} takes group 0's pose ${where}`,
          ).toBeLessThan(1e-6);
        } else {
          expect(
            Math.abs(clipTime(bind) - was),
            `heldWhileStopped: group ${g} kept ${where}`,
          ).toBeLessThan(1e-6);
        }
      }
    }
    if (rebind && playing) {
      reach("rebindWhilePlaying", seen);
      const was = timesBefore.get(0);
      if (was !== undefined) {
        expect(onCycle(t0, was), `timeKept: group 0 ${where}`).toBeLessThan(
          1e-6,
        );
      }
    }
  }
  desc.onDestroy();
}

it("keeps the groups' phases, poses and drawing through any sequence of app actions", async () => {
  const numRuns = Number(process.env.FC_NUM_RUNS ?? 128);
  await fc.assert(
    // Each case starts bound: every rule but drawsOneWay needs a bind.
    fc.asyncProperty(
      fc
        .tuple(
          fc.integer({ min: 1, max: 6 }),
          fc.array(action, { maxLength: 32 }),
        )
        .map(([n, rest]): Action[] => [{ kind: "Bind", n }, ...rest]),
      run,
    ),
    { seed: Number(process.env.FC_SEED ?? PR_SEED), numRuns },
  );
  const states = [
    "phasedThreeOrMore",
    "rebindWhilePlaying",
    "groupsAddedWhileStopped",
    "loopToggledWhilePlaying",
    "boundAgainAfterLetGo",
    "hiddenWhileBound",
  ];
  console.info(
    `reached: ${states.map((s) => `${s} ${reached.get(s) ?? 0}`).join(", ")} of ${numRuns} cases`,
  );
  // A state reached by few cases passes the PR seed and fails others.
  for (const state of states) {
    expect(reached.get(state) ?? 0, `reached ${state}`).toBeGreaterThanOrEqual(
      Math.ceil(numRuns * 0.05),
    );
  }
}, 120_000);
