/**
 * State exploration of a motion and its targets: random sequences of what
 * an app can do (frames, `targets` updates, new objects, a hook swapped
 * between binds, `castShadow`, a bind that throws, deleting the motion or a
 * target) drive the real `MotionDesc`, `InstancedMeshDesc`, `MeshDesc`
 * check and `applyInstanceMotion` patch. Draws are stood in for by running
 * each material's compile hook once per program key, as three does.
 *
 * Rules checked:
 * - stateIsOne: after every step each live target is in exactly one state:
 *   moved (one instance per selected object, the object index attribute
 *   set), its own instances (none of the motion's state left), or hidden
 *   (moved with its instance count at 0).
 * - patchedOnce: after a frame, the program a moved target draws with holds
 *   the motion's code exactly once, the one of a target drawing its own
 *   instances none of it, and the one of a hidden target at most once (a
 *   target hidden for a shadow it started casting keeps its moved program).
 * - boundIsMoved: the targets the motion holds are the ones moved or hidden.
 * - settled: after two more frames each target is in the state the
 *   expectation model gives (below), and a third frame compiles nothing and
 *   logs nothing.
 *
 * The expectation model follows the documented contract: a target that the
 * check refuses (`checkMotion`) makes `addMotion` and `update({ targets })`
 * throw with nothing changed, and is dropped (warned) on a rebuild; a
 * target whose `bindMotion` throws is dropped; a target refused while
 * drawing is hidden until it is bound again.
 *
 * Faults (each planted by hand in `instanceMotion.ts`, `MotionDesc.ts` or
 * `InstancedMeshDesc.ts`, then reverted; the PR seed failed on each):
 * - `onBeforeShadow` reads no displacement record: settled.
 * - `release` rethrows instead of letting the target go: the property
 *   throws ("no object").
 * - `patchOf` does not wrap a swapped hook again: patchedOnce.
 * - the wrapper's `inside` guard removed: settled.
 * - no generation bump for a refused key on bind: settled.
 * - `showsMotionInstances` never set: stateIsOne.
 * - a refusal hides only the meshes drawn with the refused material:
 *   stateIsOne.
 * - displacement refused at compile whatever the shadow: the regression
 *   test below (found by this exploration, seed 1010).
 *
 * Run deeper with `FC_NUM_RUNS=2000 FC_SEED=<n>`.
 */
import fc from "fast-check";
import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Material,
  MeshBasicMaterial,
  MeshDepthMaterial,
  PerspectiveCamera,
  Scene,
  type BufferGeometry,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import invariant from "tiny-invariant";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type ThreeView from "../index";
import { applyInstanceMotion } from "../mesh/instanceMotion";
import { compileMaterial } from "../test-utils/compileShaders";
import { initTestEngine } from "../test-utils/engine";

import { MeshHandle } from "./BaseHandle";
import {
  InstancedMeshDesc,
  type InstancedChildConfig,
  type InstancedMeshConfig,
  type InstancedMeshUpdate,
} from "./InstancedMeshDesc";
import { MeshDesc, type MeshConfig, type MeshUpdate } from "./MeshDesc";
import {
  MotionDesc,
  type MotionBinding,
  type MotionConfig,
  type MotionSource,
  type MotionTarget,
  type MotionUpdate,
} from "./MotionDesc";
import type { ViewContext } from "./ViewContext";

// Cameras are encoded for the GPU in a WASM these tests do not load.
vi.mock("@navaramap/three-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@navaramap/three-api")>()),
  encodePositionRTE: vi.fn(),
}));

beforeAll(initTestEngine);

const PR_SEED = 20261210;
const SETUP = "bool nvr_motionSetup()";

type HookKind = "ok" | "broken" | "displace";

const EDITS: Record<HookKind, (vertex: string) => string> = {
  ok: (v) => v,
  broken: (v) => v.replace("void main() {", "void nvr_main() {"),
  displace: (v) =>
    v.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\ntransformed.y += 1.0;",
    ),
};

/** Counts hook runs, which stand in for program compiles. */
const world = { compiles: 0 };

let hooksSet = 0;

/**
 * Sets `material`'s hook; `chained` keeps the one it has and runs it first.
 * Each hook names itself in the program key, as an app must when it swaps
 * hooks of one source text (three's default key is that text).
 */
function setHook(material: Material, kind: HookKind, chained: boolean): void {
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey.bind(material);
  const edit = EDITS[kind];
  const name = `hook${++hooksSet}:${kind}`;
  material.onBeforeCompile = chained
    ? (shader: WebGLProgramParametersWithUniforms, renderer: WebGLRenderer) => {
        previous.call(material, shader, renderer);
        world.compiles++;
        shader.vertexShader = edit(shader.vertexShader);
      }
    : (shader: WebGLProgramParametersWithUniforms) => {
        world.compiles++;
        shader.vertexShader = edit(shader.vertexShader);
      };
  material.customProgramCacheKey = chained
    ? () => `${previousKey()}|${name}`
    : () => name;
}

/** A target with a failing bind on demand. */
type Probe = {
  meshes(): InstancedMesh[];
  material(): Material;
  /** Whether it has a `checkMotion` that refuses. */
  readonly checks: boolean;
  failNext: boolean;
  /** Bound by a motion now (moved or hidden). */
  bound(): boolean;
  /** Its own instance count when not moved. */
  readonly own: number;
};

class InstancedTarget
  extends InstancedMeshDesc<
    BoxGeometry,
    MeshBasicMaterial,
    InstancedMeshConfig,
    InstancedMeshUpdate,
    InstancedChildConfig
  >
  implements MotionTarget, Probe
{
  readonly checks = true;
  readonly own = 2;
  failNext = false;
  protected getChildConfigs(): InstancedChildConfig[] {
    return [{}, {}];
  }
  protected createGeometry(): BoxGeometry {
    return new BoxGeometry();
  }
  protected createMaterial(): MeshBasicMaterial {
    return new MeshBasicMaterial();
  }
  protected getInstanceColor(): undefined {
    return undefined;
  }
  bindMotion(binding: MotionBinding | undefined): void {
    if (binding && this.failNext) {
      this.failNext = false;
      // Fails after the descriptor let go of the motion it had.
      this.moveInstances(
        {
          ...binding,
          object: () => {
            throw new Error("no object");
          },
        },
        {},
      );
      return;
    }
    this.moveInstances(binding, {});
  }
  meshes(): InstancedMesh[] {
    return this.raw ? [this.raw] : [];
  }
  material(): Material {
    invariant(this.raw, "created");
    return this.raw.material as Material;
  }
  bound(): boolean {
    return this.movedByMotion;
  }
}

/**
 * Two meshes moved in one call, as a glTF's are; the hook of the first one's
 * material changes, the second keeps its own.
 */
class GroupTarget
  extends MeshDesc<MeshConfig, MeshUpdate, Group>
  implements MotionTarget, Probe
{
  readonly own = 2;
  failNext = false;
  private readonly shared = new MeshBasicMaterial();
  private readonly other = new MeshBasicMaterial();
  private parts: InstancedMesh[] = [];
  private undo?: () => void;
  constructor(
    view: ThreeView,
    ctx: ViewContext,
    readonly checks: boolean,
  ) {
    super(view, ctx, {});
  }
  createMesh(): Group {
    const group = new Group();
    this.parts = [this.shared, this.other].map((material) => {
      const mesh = new InstancedMesh(new BoxGeometry(), material, 8);
      mesh.count = this.own;
      return mesh;
    });
    group.add(...this.parts);
    return group;
  }
  override checkMotion(binding: MotionBinding): void {
    if (this.checks) super.checkMotion(binding);
  }
  bindMotion(binding: MotionBinding | undefined): void {
    this.undo?.();
    this.undo = undefined;
    for (const mesh of this.parts) mesh.count = this.own;
    if (!binding) return;
    for (const mesh of this.parts) mesh.count = binding.objects.length;
    if (this.failNext) {
      this.failNext = false;
      throw new Error("bind failed");
    }
    this.undo = applyInstanceMotion(this.parts, binding, {
      radius: 1,
      label: this.id,
    });
  }
  meshes(): InstancedMesh[] {
    return this.parts;
  }
  material(): Material {
    return this.shared;
  }
  bound(): boolean {
    return this.undo !== undefined;
  }
}

/** Objects `0..n-1`; `even` selects the even ones. */
class ExploredMotion extends MotionDesc<MotionConfig, MotionUpdate> {
  n = 3;
  protected createSource(): MotionSource {
    const n = this.n;
    return {
      shader: {
        vertex:
          "bool nvr_motion(int o, out vec3 h, out vec3 l, out mat3 a) { h = vec3(0.0); l = vec3(0.0); a = mat3(1.0); return true; }",
        uniforms: {},
        defines: {},
        cacheKey: "explored",
      },
      objects: Int32Array.from({ length: n }, (_, i) => i),
      object: (i) => ({ id: i, properties: { even: i % 2 === 0 } }),
    };
  }
  protected disposeSource(): void {}
  replaceObjects(n: number, targets?: MotionConfig["targets"]): void {
    this.updateMotionConfig(targets ? { targets } : {}, () => {
      this.n = n;
    });
  }
}

const even = ({ properties }: { properties: Record<string, unknown> }) =>
  properties.even === true;

type Action =
  | { kind: "Frame" }
  | { kind: "Targets"; members: boolean[]; filtered: boolean }
  | { kind: "Objects"; n: number }
  | { kind: "Hook"; target: number; hook: HookKind; chained: boolean }
  | { kind: "CastShadow"; target: number; on: boolean }
  | { kind: "FailNextBind"; target: number }
  | { kind: "DeleteMotion" }
  | { kind: "AddMotion"; members: boolean[]; filtered: boolean }
  | { kind: "DeleteTarget"; target: number }
  /** Displaces, then casts a shadow while moved, then new objects. */
  | { kind: "ShadowThenRebuild"; target: number; n: number }
  /** Displaces, then casts a shadow while moved, then draws. */
  | { kind: "ShadowWhileMoved"; target: number };

const TARGETS = 3;
const target = fc.integer({ min: 0, max: TARGETS - 1 });
const members = fc.array(fc.boolean(), {
  minLength: TARGETS,
  maxLength: TARGETS,
});
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: "Frame" as const }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("Targets" as const),
      members,
      filtered: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("Objects" as const),
      n: fc.integer({ min: 1, max: 4 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("Hook" as const),
      target,
      hook: fc.constantFrom<HookKind>("ok", "broken", "displace"),
      chained: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("CastShadow" as const),
      target,
      on: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("FailNextBind" as const),
      target,
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "DeleteMotion" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("AddMotion" as const),
      members,
      filtered: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("DeleteTarget" as const),
      target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("ShadowWhileMoved" as const),
      target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("ShadowThenRebuild" as const),
      target,
      n: fc.integer({ min: 1, max: 4 }),
    }),
  },
);

/** What the contract says of one target; computed without the implementation. */
type Expected = {
  /** In the motion's `targets`. */
  member: boolean;
  /** Hook edits in effect, oldest first: a plain hook resets them. */
  edits: HookKind[];
  /** Its hook chains an earlier one. */
  chained: boolean;
  castShadow: boolean;
  /** Refused while drawing since it was last bound. */
  hidden: boolean;
  deleted: boolean;
  failNext: boolean;
};

const breaks = (e: Expected) => e.edits.includes("broken");
const displaces = (e: Expected) => e.edits.includes("displace");
/** What the shader shows, refused by a check and while drawing alike. */
const refusedByShader = (e: Expected) =>
  breaks(e) || (displaces(e) && e.castShadow);

/** States a run reached, for the reachability check. */
type Reached =
  | "moved"
  | "hidden"
  | "updateThrew"
  | "rebuildDropped"
  | "bindDropped"
  | "chainedMoved"
  | "hiddenByShadow";

function explore(actions: Action[], reached: Set<Reached>): void {
  const handles: MeshHandle[] = [];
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
    registerPickResolver: vi.fn(),
    unregisterPickResolver: vi.fn(),
    getRenderer: () => ({ properties: { get: () => ({}) } }),
    _getMeshes: function* () {
      yield* handles;
    },
  } as unknown as ViewContext;
  const view = { buffers: {} } as unknown as ThreeView;

  const probes: (Probe & MeshDesc)[] = [
    new InstancedTarget(view, ctx, {}),
    new GroupTarget(view, ctx, true),
    new GroupTarget(view, ctx, false),
  ];
  for (const probe of probes) {
    probe.onCreate();
    handles.push(new MeshHandle(probe));
  }
  const expected: Expected[] = probes.map(() => ({
    member: false,
    edits: [],
    chained: false,
    castShadow: false,
    hidden: false,
    deleted: false,
    failNext: false,
  }));
  let objects = 3;
  let filtered = false;
  let motion: ExploredMotion | undefined;

  /** Vertex shaders compiled, by material and program key. */
  const programs = new WeakMap<Material, Map<string, string>>();
  const draw = (material: Material) => {
    const key = material.customProgramCacheKey();
    let byKey = programs.get(material);
    if (!byKey) programs.set(material, (byKey = new Map()));
    if (!byKey.has(key)) byKey.set(key, compileMaterial(material));
  };
  const current = (material: Material) =>
    programs.get(material)?.get(material.customProgramCacheKey());

  const shadow = new PerspectiveCamera();
  const frame = () => {
    probes.forEach((probe, i) => {
      if (expected[i].deleted) return;
      for (const mesh of probe.meshes()) {
        if (mesh.count === 0) continue;
        draw(mesh.material as Material);
        if (!mesh.castShadow) continue;
        if (mesh.customDepthMaterial) draw(mesh.customDepthMaterial);
        mesh.onBeforeShadow(
          {} as WebGLRenderer,
          new Scene(),
          shadow,
          shadow,
          mesh.geometry as BufferGeometry,
          new MeshDepthMaterial(),
          new Group(),
        );
      }
    });
  };

  const selected = () => (filtered ? Math.ceil(objects / 2) : objects);

  type Observed = "moved" | "own" | "hidden";
  const observe = (i: number): Observed => {
    const probe = probes[i];
    const meshes = probe.meshes();
    // The motion's depth material marks a moved mesh; the object index
    // stays on the geometry once it is let go.
    const marked = meshes.map((mesh) => mesh.customDepthMaterial !== undefined);
    const counts = meshes.map((mesh) => mesh.count);
    const name = `stateIsOne: target ${i}`;
    if (!probe.bound()) {
      expect(marked, `${name} own, no motion depth material`).not.toContain(
        true,
      );
      expect(counts, `${name} own instances`).toEqual(
        meshes.map(() => probe.own),
      );
      return "own";
    }
    expect(marked, `${name} moved, motion depth material set`).not.toContain(
      false,
    );
    if (counts.every((count) => count === 0)) return "hidden";
    expect(counts, `${name} moved, one instance per object`).toEqual(
      meshes.map(() => selected()),
    );
    return "moved";
  };

  const targetsConfig = (chosen: boolean[]) =>
    handles.flatMap((handle, i) =>
      chosen[i] && !expected[i].deleted
        ? [filtered ? { mesh: handle, filter: even } : handle]
        : [],
    );

  /** The model's side of binding `i`, after its check passed. */
  const bindExpected = (i: number) => {
    const e = expected[i];
    e.hidden = false;
    if (e.failNext) {
      e.failNext = false;
      e.member = false;
      reached.add("bindDropped");
    }
  };

  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const shadowWhileMoved = (t: number): Action[] => [
      { kind: "CastShadow", target: t, on: false },
      { kind: "Hook", target: t, hook: "displace", chained: false },
      { kind: "CastShadow", target: t, on: true },
      { kind: "Frame" },
    ];
    const steps = actions.flatMap((step): Action[] => {
      if (step.kind === "ShadowWhileMoved")
        return shadowWhileMoved(step.target);
      if (step.kind === "ShadowThenRebuild") {
        return [
          ...shadowWhileMoved(step.target),
          { kind: "Objects", n: step.n },
        ];
      }
      return [step];
    });
    for (const step of steps) {
      switch (step.kind) {
        case "Frame": {
          frame();
          probes.forEach((_, i) => {
            const e = expected[i];
            if (motion && e.member && !e.deleted && refusedByShader(e)) {
              e.hidden = true;
            }
          });
          // patchedOnce
          probes.forEach((probe, i) => {
            if (expected[i].deleted) return;
            const state = observe(i);
            const vertex = current(probe.material());
            if (vertex === undefined) return;
            const copies = vertex.split(SETUP).length - 1;
            // A target hidden for a shadow it started casting still draws
            // its moved program, with no instances.
            if (state === "hidden") {
              expect(
                copies,
                `patchedOnce: target ${i} (hidden)`,
              ).toBeLessThanOrEqual(1);
            } else {
              expect(copies, `patchedOnce: target ${i} (${state})`).toBe(
                state === "moved" ? 1 : 0,
              );
            }
          });
          break;
        }
        case "Targets": {
          if (!motion) break;
          const wasFiltered: boolean = filtered;
          filtered = step.filtered;
          const next = targetsConfig(step.members);
          // Entries that bind: new ones, or all when the filter changed.
          const binds = probes.flatMap((_, i) =>
            step.members[i] &&
            !expected[i].deleted &&
            (!expected[i].member || wasFiltered !== filtered)
              ? [i]
              : [],
          );
          const refused = binds.some(
            (i) => probes[i].checks && refusedByShader(expected[i]),
          );
          let threw = false;
          try {
            motion.onUpdateConfig({ targets: next });
          } catch {
            threw = true;
          }
          expect(threw, "settled: a refused target throws the update").toBe(
            refused,
          );
          if (refused) {
            filtered = wasFiltered;
            reached.add("updateThrew");
            break;
          }
          probes.forEach((_, i) => {
            const e = expected[i];
            if (e.deleted) return;
            if (!step.members[i]) {
              e.member = false;
              e.hidden = false;
            } else if (binds.includes(i)) {
              e.member = true;
              bindExpected(i);
            }
          });
          break;
        }
        case "Objects": {
          objects = step.n;
          if (!motion) break;
          motion.replaceObjects(step.n);
          probes.forEach((probe, i) => {
            const e = expected[i];
            if (!e.member || e.deleted) return;
            if (probe.checks && refusedByShader(e)) {
              e.member = false;
              e.hidden = false;
              reached.add("rebuildDropped");
              return;
            }
            bindExpected(i);
          });
          break;
        }
        case "Hook": {
          const e = expected[step.target];
          if (e.deleted) break;
          const probe = probes[step.target];
          const chosen = expected.map((x) => x.member);
          // The documented way: out of `targets`, change it, back in.
          if (motion && e.member) {
            motion.onUpdateConfig({
              targets: targetsConfig(
                chosen.map((m, i) => m && i !== step.target),
              ),
            });
            e.member = false;
            e.hidden = false;
          }
          setHook(probe.material(), step.hook, step.chained);
          e.edits = step.chained ? [...e.edits, step.hook] : [step.hook];
          e.chained = step.chained;
          if (motion && chosen[step.target]) {
            const refused = probe.checks && refusedByShader(e);
            let threw = false;
            try {
              motion.onUpdateConfig({ targets: targetsConfig(chosen) });
            } catch {
              threw = true;
            }
            expect(threw, "settled: a refused hook throws the update").toBe(
              refused,
            );
            if (refused) {
              reached.add("updateThrew");
            } else {
              e.member = true;
              bindExpected(step.target);
            }
          }
          break;
        }
        case "CastShadow": {
          const e = expected[step.target];
          if (e.deleted) break;
          for (const mesh of probes[step.target].meshes()) {
            mesh.castShadow = step.on;
          }
          e.castShadow = step.on;
          break;
        }
        case "FailNextBind": {
          const e = expected[step.target];
          if (e.deleted) break;
          probes[step.target].failNext = true;
          e.failNext = true;
          break;
        }
        case "DeleteMotion": {
          if (!motion) break;
          motion.onDestroy();
          motion = undefined;
          for (const e of expected) {
            e.member = false;
            e.hidden = false;
          }
          break;
        }
        case "AddMotion": {
          if (motion) break;
          filtered = step.filtered;
          const created = new ExploredMotion(view, ctx, {
            targets: targetsConfig(step.members),
          });
          created.n = objects;
          const live = probes.flatMap((_, i) =>
            step.members[i] && !expected[i].deleted ? [i] : [],
          );
          const refused = live.some(
            (i) => probes[i].checks && refusedByShader(expected[i]),
          );
          let threw = false;
          try {
            created.onCreate();
          } catch {
            threw = true;
          }
          expect(threw, "settled: a refused target throws addMotion").toBe(
            refused,
          );
          if (refused) {
            reached.add("updateThrew");
            break;
          }
          motion = created;
          for (const i of live) {
            expected[i].member = true;
            bindExpected(i);
          }
          break;
        }
        case "ShadowWhileMoved":
        case "ShadowThenRebuild":
          break;
        case "DeleteTarget": {
          const e = expected[step.target];
          if (e.deleted) break;
          handles[step.target].delete();
          e.deleted = true;
          e.member = false;
          break;
        }
      }
      // stateIsOne and boundIsMoved
      let held = 0;
      probes.forEach((probe, i) => {
        if (expected[i].deleted) return;
        observe(i);
        if (probe.bound()) held++;
      });
      const bound = motion
        ? (motion as unknown as { bound: Map<unknown, unknown> }).bound.size
        : 0;
      expect(bound, "boundIsMoved").toBe(held);
    }

    // settled
    frame();
    frame();
    probes.forEach((_, i) => {
      const e = expected[i];
      if (e.deleted) return;
      if (motion && e.member && refusedByShader(e)) e.hidden = true;
      const want: Observed =
        !motion || !e.member ? "own" : e.hidden ? "hidden" : "moved";
      expect(observe(i), `settled: target ${i}`).toBe(want);
      if (want === "moved") reached.add("moved");
      if (want === "hidden") reached.add("hidden");
      if (want === "hidden" && !breaks(e)) reached.add("hiddenByShadow");
      if (want === "moved" && e.chained) reached.add("chainedMoved");
    });
    const compiles = world.compiles;
    const logged = errors.mock.calls.length + warns.mock.calls.length;
    frame();
    expect(world.compiles, "settled: a settled frame compiles nothing").toBe(
      compiles,
    );
    expect(
      errors.mock.calls.length + warns.mock.calls.length,
      "settled: a settled frame logs nothing",
    ).toBe(logged);
    motion?.onDestroy();
  } finally {
    errors.mockRestore();
    warns.mockRestore();
  }
}

const runs = Number(process.env.FC_NUM_RUNS ?? 128);
const seed = Number(process.env.FC_SEED ?? PR_SEED);

describe("Motion and its targets under random sequences", () => {
  it("keeps every target in one state, patched once, as the contract says", () => {
    const counts = new Map<Reached, number>();
    fc.assert(
      fc.property(fc.array(action, { maxLength: 32 }), (actions) => {
        const reached = new Set<Reached>();
        explore(
          [
            { kind: "AddMotion", members: [true, true, true], filtered: false },
            ...actions,
          ],
          reached,
        );
        for (const state of reached) {
          counts.set(state, (counts.get(state) ?? 0) + 1);
        }
      }),
      { seed, numRuns: runs },
    );
    // Reachability: an invariant over a state no case reaches proves nothing.
    const report = Object.fromEntries(counts);
    console.info("motion exploration reached", report);
    for (const state of [
      "moved",
      "hidden",
      "updateThrew",
      "rebuildDropped",
      "bindDropped",
      "chainedMoved",
      "hiddenByShadow",
    ] satisfies Reached[]) {
      expect(
        counts.get(state) ?? 0,
        `reached ${state} in ${runs} runs`,
      ).toBeGreaterThanOrEqual(Math.max(1, Math.floor(runs / 32)));
    }
  });
});

describe("regressions", () => {
  const start: Action = {
    kind: "AddMotion",
    members: [true, true, true],
    filtered: false,
  };

  it("moves a target that stopped casting the shadow its displacement was refused for", () => {
    explore(
      [
        start,
        { kind: "CastShadow", target: 2, on: true },
        { kind: "Hook", target: 2, hook: "displace", chained: false },
        { kind: "CastShadow", target: 2, on: false },
      ],
      new Set(),
    );
  });
});
