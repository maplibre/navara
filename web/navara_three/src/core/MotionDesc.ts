import type { BaseEventMap } from "@navaramap/core";
import type { IUniform } from "three";

import type { Color } from "../Color";
import type ThreeView from "../index";

import {
  BaseDesc,
  type BaseDescConfig,
  type BaseDescConfigUpdate,
  type BaseInstance,
} from "./BaseDesc";
import type { MeshHandle } from "./BaseHandle";
import type { MeshDesc } from "./MeshDesc";
import type { ViewContext } from "./ViewContext";

/** The GLSL a motion places its objects with, for the vertex stage. */
export type MotionShader = {
  /**
   * Inserted before `main()`. In a {@link MotionBinding} it defines
   * `bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes)`;
   * in a {@link MotionSource}, `nvr_motionPose` with the same signature.
   * Both give the object's ECEF position split into RTE halves
   * (`encodePositionRTE`), and its axes as unit columns, +Y up, +Z ahead,
   * +X to its left. They return false while the object is not shown.
   */
  vertex: string;
  uniforms: Record<string, IUniform>;
  defines: Record<string, number | string>;
  /** Tells programs apart whose `vertex` or `defines` differ. */
  cacheKey: string;
};

/** An object a motion moves, as picks report it. */
export type MotionObject = {
  id: string | number;
  properties: Record<string, unknown>;
  color?: Color;
};

/** What a motion hands the mesh it moves. */
export type MotionBinding = {
  /** Id of the motion descriptor. */
  readonly motionId: string;
  readonly shader: MotionShader;
  /** The object each instance follows, by instance. */
  readonly objects: Int32Array;
  /** The object at index `object` of the motion (a value of `objects`). */
  object(object: number): MotionObject;
};

/**
 * A mesh descriptor a motion can move: one instance per object it is given,
 * placed by the motion's GLSL. `applyInstanceMotion` does the shader work
 * for an `InstancedMesh`.
 */
export type MotionTarget = {
  /**
   * Draw `binding.objects` where the motion places them, or, with
   * `undefined`, return to drawing the descriptor's own instances.
   */
  bindMotion(binding: MotionBinding | undefined): void;
};

export function isMotionTarget(value: unknown): value is MotionTarget {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<MotionTarget>).bindMotion === "function"
  );
}

/**
 * A mesh a motion moves. A target without a filter draws all objects. A filter selects
 * objects when the target is bound or the source is rebuilt.
 */
export type MotionTargetConfig =
  MeshHandle | { mesh: MeshHandle; filter?: (object: MotionObject) => boolean };

export type MotionConfig = {
  type?: "motion";
  targets?: MotionTargetConfig[];
} & BaseDescConfig;

export type MotionUpdate = Pick<MotionConfig, "targets"> & BaseDescConfigUpdate;

/** What a {@link MotionDesc} subclass moves, and how. */
export type MotionSource = {
  /**
   * Its `vertex` defines `nvr_motionPose` with the signature of
   * `nvr_motion` ({@link MotionShader}); the base class adds `nvr_motion`,
   * which also hides every object while the motion is not visible.
   */
  shader: MotionShader;
  /** Indices of all objects, in the order targets draw them. */
  readonly objects: Int32Array;
  object(object: number): MotionObject;
};

type TargetEntry = {
  handle: MeshHandle;
  filter?: (object: MotionObject) => boolean;
};

const VISIBILITY_GLSL = /* glsl */ `
uniform float nvr_motionVisible;
bool nvr_motion(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    if (nvr_motionVisible < 0.5) {
        positionHigh = vec3(0.0);
        positionLow = vec3(0.0);
        axes = mat3(1.0);
        return false;
    }
    return nvr_motionPose(object, positionHigh, positionLow, axes);
}
`;

/** The motion each mesh descriptor is bound to, across views and motions. */
const boundBy = new WeakMap<MeshDesc, MotionDesc>();

function entryOf(config: MotionTargetConfig): TargetEntry {
  if (!("mesh" in config)) return { handle: config };
  return { handle: config.mesh, filter: config.filter };
}

function selectObjects(source: MotionSource, entry: TargetEntry): Int32Array {
  const { filter } = entry;
  if (filter === undefined) return source.objects.slice();
  try {
    return source.objects.filter((index) => {
      const selected = filter(source.object(index));
      if (typeof selected !== "boolean") {
        throw new TypeError("Motion target filter must return a boolean");
      }
      return selected;
    });
  } catch (error) {
    console.error(`Motion target "${entry.handle.id}": filter failed`, error);
    return new Int32Array(0);
  }
}

/**
 * Abstract base class of motion descriptors: what moves the instances of
 * other mesh descriptors over time. A motion places each of its objects on
 * the GPU (position and axes) and draws nothing itself; the meshes in its
 * `targets` draw one instance per object at the place it gives.
 *
 * A subclass implements {@link createSource} and {@link disposeSource}, and
 * calls {@link rebuild} when what it moves changes. Per-frame work goes in
 * `update()`, which runs before the frame renders.
 *
 * @example
 * ```typescript
 * view.registerMotion("orbit", OrbitMotionDesc);
 * const spheres = view.addMesh({ spheres: { color } });
 * const motion = view.addMotion({ orbit: { period: 60 }, targets: [spheres] });
 * motion.update({ targets: [] }); // the spheres draw their own children again
 * ```
 */
export abstract class MotionDesc<
  Config extends MotionConfig = MotionConfig,
  UpdateConfig extends MotionUpdate = MotionUpdate,
  CustomEvent extends BaseEventMap = BaseEventMap,
> extends BaseDesc<Config, UpdateConfig, BaseInstance, CustomEvent> {
  private targetEntries: TargetEntry[];
  private bound = new Map<
    MeshDesc,
    {
      entry: TargetEntry;
      source: MotionSource | undefined;
      onDeleted: () => void;
    }
  >();
  private source?: MotionSource;
  private visibleUniform = { value: 1 };

  constructor(
    view: ThreeView,
    ctx: ViewContext,
    config: Config = {} as Config,
  ) {
    super(view, ctx, config);
    this.targetEntries = (config.targets ?? []).map(entryOf);
  }

  /**
   * What the motion moves, or `undefined` when it has nothing to move
   * (e.g. its input is unusable). Called on create and by {@link rebuild}.
   */
  protected abstract createSource(): MotionSource | undefined;

  /** Frees a source of {@link createSource} once no target reads it. */
  protected abstract disposeSource(source: MotionSource): void;

  /** Per-frame hook, run before the frame renders. */
  update?(time: number): void;

  onCreate(): void {
    this.validate(this.targetEntries);
    this._instance = { visible: this.visible };
    this.visibleUniform.value = this.visible ? 1 : 0;
    this.rebuild();
  }

  /** Replaces the source and hands every target the new one. */
  protected rebuild(): void {
    const previous = this.source;
    this.source = this.createSource();
    this.bindTargets(this.targetEntries, true);
    if (previous) this.disposeSource(previous);
    this.requestUpdate();
  }

  onUpdateConfig(updates: UpdateConfig): void {
    this.updateMotionConfig(updates);
  }

  protected updateMotionConfig(
    updates: UpdateConfig,
    replaceSource?: () => void,
  ): void {
    // A rejected `targets` throws before anything of the update applies.
    const entries = updates.targets?.map(entryOf);
    if (entries) this.validate(entries);
    super.onUpdateConfig(updates);
    this.visibleUniform.value = this.visible ? 1 : 0;
    if (entries) this.targetEntries = entries;
    if (replaceSource) {
      replaceSource();
      this.rebuild();
    } else if (entries && this._instance) {
      this.bindTargets(entries, false);
    }
  }

  onDestroy(): void {
    for (const [desc, bound] of this.bound) this.unbind(desc, bound);
    if (this.source) this.disposeSource(this.source);
    this.source = undefined;
    this.targetEntries = [];
    super.onDestroy();
  }

  /** Throws for a target this motion cannot take; changes nothing. */
  private validate(entries: readonly TargetEntry[]): void {
    const seen = new Set<MeshDesc>();
    const meshes = new Set<MeshDesc>();
    for (const handle of this.ctx._getMeshes()) meshes.add(handle.ref);
    for (const { handle } of entries) {
      const desc = handle.ref;
      if (!meshes.has(desc)) {
        throw new Error(
          `Motion "${this.id}": mesh "${handle.id}" is not a mesh of this view`,
        );
      }
      if (!isMotionTarget(desc)) {
        throw new Error(
          `Motion "${this.id}": mesh "${handle.id}" cannot be moved by a motion`,
        );
      }
      if (seen.has(desc)) {
        throw new Error(
          `Motion "${this.id}": mesh "${handle.id}" is listed twice in targets`,
        );
      }
      seen.add(desc);
      const owner = boundBy.get(desc);
      if (owner && owner !== this) {
        throw new Error(
          `Motion "${this.id}": mesh "${handle.id}" is already moved by motion "${owner.id}"`,
        );
      }
    }
  }

  private bindTargets(entries: readonly TargetEntry[], force: boolean): void {
    const source = this.source;
    const next = new Map<MeshDesc, TargetEntry>();
    for (const entry of entries) next.set(entry.handle.ref, entry);
    for (const [desc, bound] of this.bound) {
      if (!next.has(desc)) this.unbind(desc, bound);
    }
    for (const [desc, entry] of next) {
      if (this.source !== source) return;
      if (
        entries !== this.targetEntries &&
        !this.targetEntries.includes(entry)
      ) {
        continue;
      }
      const owner = boundBy.get(desc);
      if (desc.destroyed || (owner && owner !== this)) {
        this.targetEntries = this.targetEntries.filter(
          (target) => target !== entry,
        );
        continue;
      }
      const bound = this.bound.get(desc);
      if (
        bound &&
        !force &&
        bound.source === source &&
        bound.entry.filter === entry.filter
      )
        continue;
      if (bound) {
        bound.entry = entry;
        bound.source = source;
      } else {
        const onDeleted = () => this.forget(desc);
        entry.handle.on("deleted", onDeleted);
        this.bound.set(desc, { entry, source, onDeleted });
        boundBy.set(desc, this);
      }
      const binding = this.bindingFor(entry);
      if (this.source === source && this.bound.get(desc)?.entry === entry) {
        (desc as unknown as MotionTarget).bindMotion(binding);
      }
    }
  }

  private unbind(
    desc: MeshDesc,
    bound: { entry: TargetEntry; onDeleted: () => void },
  ): void {
    bound.entry.handle.off("deleted", bound.onDeleted);
    this.bound.delete(desc);
    boundBy.delete(desc);
    if (!desc.destroyed) {
      (desc as unknown as MotionTarget).bindMotion(undefined);
    }
  }

  /** A target was deleted: drop it without calling into it. */
  private forget(desc: MeshDesc): void {
    const bound = this.bound.get(desc);
    if (!bound) return;
    bound.entry.handle.off("deleted", bound.onDeleted);
    this.bound.delete(desc);
    boundBy.delete(desc);
    this.targetEntries = this.targetEntries.filter(
      (e) => e.handle.ref !== desc,
    );
  }

  private bindingFor(entry: TargetEntry): MotionBinding | undefined {
    const source = this.source;
    if (!source) return undefined;
    const shader = source.shader;
    return {
      motionId: this.id,
      shader: {
        vertex: `${shader.vertex}\n${VISIBILITY_GLSL}`,
        uniforms: {
          ...shader.uniforms,
          nvr_motionVisible: this.visibleUniform,
        },
        defines: shader.defines,
        cacheKey: shader.cacheKey,
      },
      objects: selectObjects(source, entry),
      object: (object) => source.object(object),
    };
  }
}
