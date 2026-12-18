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
  /**
   * Smallest diameter, in pixels, of an instance's bounding sphere on
   * screen, from the target's config. `applyInstanceMotion` applies it.
   */
  readonly minimumPixelSize?: number;
};

/**
 * A mesh descriptor a motion can move: one instance per object it is given,
 * placed by the motion's GLSL. `applyInstanceMotion` does the shader work
 * for an `InstancedMesh`, and `checkInstanceMotion` the check.
 */
export type MotionTarget = {
  /**
   * Draw `binding.objects` where the motion places them, or, with
   * `undefined`, return to drawing the descriptor's own instances.
   */
  bindMotion(binding: MotionBinding | undefined): void;
  /**
   * Throws, changing nothing, when this mesh cannot draw `binding`; the
   * message lists the reasons. The motion calls it before
   * {@link bindMotion} with the same binding, so `addMotion` and
   * `update({ targets })` throw it. An update that also replaces what the
   * motion moves warns with `console.warn` instead and drops the target.
   */
  checkMotion?(binding: MotionBinding): void;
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
  | MeshHandle
  | {
      mesh: MeshHandle;
      filter?: (object: MotionObject) => boolean;
      /**
       * Smallest diameter, in pixels, of an instance's bounding sphere on
       * screen: a farther instance is drawn larger. Default 0.
       */
      minimumPixelSize?: number;
    };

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
  minimumPixelSize?: number;
};

/**
 * The `nvr_motion` a binding hands its meshes: the source's `nvr_motionPose`
 * while the motion is shown. Exported for tests that compile a binding's GLSL.
 */
export const VISIBILITY_GLSL = /* glsl */ `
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
  return {
    handle: config.mesh,
    filter: config.filter,
    minimumPixelSize: config.minimumPixelSize,
  };
}

/** Whether a target bound with `bound` draws as `entry` asks. */
function sameTarget(bound: TargetEntry, entry: TargetEntry): boolean {
  return (
    bound.filter === entry.filter &&
    bound.minimumPixelSize === entry.minimumPixelSize
  );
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
  /** Counts `targets` updates, so one a filter makes while checking wins. */
  private targetsVersion = 0;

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

  /**
   * Per-frame hook, run before each frame that renders: the view renders only
   * frames that something asks for, so call `requestUpdate()` here to render
   * the next frame too, for as long as something moves.
   */
  update?(time: number): void;

  onCreate(): void {
    this.validate(this.targetEntries);
    this.visibleUniform.value = this.visible ? 1 : 0;
    this.source = this.createSource();
    let checked: Map<TargetEntry, MotionBinding | undefined>;
    try {
      checked = this.checkTargets(this.targetEntries, true, true);
    } catch (error) {
      if (this.source) this.disposeSource(this.source);
      this.source = undefined;
      throw error;
    }
    this._instance = { visible: this.visible };
    this.bindTargets(this.targetEntries, true, checked);
    this.requestUpdate();
  }

  /**
   * Replaces the source and hands every target the new one. A target that
   * refuses it is reported and dropped from `targets`.
   */
  protected rebuild(): void {
    const previous = this.source;
    this.source = this.createSource();
    const checked = this.checkTargets(this.targetEntries, true, false);
    this.bindTargets(this.targetEntries, true, checked);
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
    let entries = updates.targets?.map(entryOf);
    if (entries) this.validate(entries);
    const version = entries ? ++this.targetsVersion : this.targetsVersion;
    const checked =
      entries && !replaceSource && this._instance
        ? this.checkTargets(entries, false, true)
        : undefined;
    // A filter updated `targets` while they were checked: that update wins.
    if (this.targetsVersion !== version) entries = undefined;
    super.onUpdateConfig(updates);
    this.visibleUniform.value = this.visible ? 1 : 0;
    if (entries) this.targetEntries = entries;
    if (replaceSource) {
      replaceSource();
      this.rebuild();
    } else if (entries && this._instance) {
      this.bindTargets(entries, false, checked);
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
    for (const { handle, minimumPixelSize } of entries) {
      const desc = handle.ref;
      if (
        minimumPixelSize !== undefined &&
        !(Number.isFinite(minimumPixelSize) && minimumPixelSize >= 0)
      ) {
        throw new Error(
          `Motion "${this.id}": mesh "${handle.id}" has minimumPixelSize ${minimumPixelSize}: give a finite number of pixels, 0 or more`,
        );
      }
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

  /** Whether {@link bindTargets} would hand `entry` a binding. */
  private needsBinding(entry: TargetEntry, force: boolean): boolean {
    const desc = entry.handle.ref;
    const owner = boundBy.get(desc);
    if (desc.destroyed || (owner && owner !== this)) return false;
    const bound = this.bound.get(desc);
    return !(
      bound &&
      !force &&
      bound.source === this.source &&
      sameTarget(bound.entry, entry)
    );
  }

  /**
   * The bindings {@link bindTargets} hands `entries`, each checked by its
   * target. With `strict` the first refusal throws; otherwise each is
   * reported and its entry dropped from `targets`.
   */
  private checkTargets(
    entries: readonly TargetEntry[],
    force: boolean,
    strict: boolean,
  ): Map<TargetEntry, MotionBinding | undefined> {
    const checked = new Map<TargetEntry, MotionBinding | undefined>();
    for (const entry of entries) {
      if (!this.needsBinding(entry, force)) continue;
      const binding = this.bindingFor(entry);
      const target = entry.handle.ref as unknown as MotionTarget;
      let reason: string | undefined;
      try {
        if (binding) target.checkMotion?.(binding);
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (reason !== undefined) {
        const message = `Motion "${this.id}" cannot move mesh "${entry.handle.id}":\n${reason}`;
        if (strict) throw new Error(message);
        console.warn(message);
        this.targetEntries = this.targetEntries.filter((e) => e !== entry);
        continue;
      }
      checked.set(entry, binding);
    }
    return checked;
  }

  private bindTargets(
    entries: readonly TargetEntry[],
    force: boolean,
    checked: ReadonlyMap<TargetEntry, MotionBinding | undefined> = new Map(),
  ): void {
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
        sameTarget(bound.entry, entry)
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
      const binding = checked.has(entry)
        ? checked.get(entry)
        : this.bindingFor(entry);
      if (this.source === source && this.bound.get(desc)?.entry === entry) {
        try {
          (desc as unknown as MotionTarget).bindMotion(binding);
        } catch (error) {
          this.release(desc, entry, error);
        }
      }
    }
  }

  /**
   * Lets go of a target whose `bindMotion` threw (one without `checkMotion`
   * can refuse only there), so that no motion keeps it, and drops it from
   * `targets`; the other targets still bind.
   */
  private release(desc: MeshDesc, entry: TargetEntry, error: unknown): void {
    console.error(
      `Motion "${this.id}" dropped mesh "${entry.handle.id}" from its targets: binding it threw`,
      error,
    );
    this.targetEntries = this.targetEntries.filter((e) => e !== entry);
    const bound = this.bound.get(desc);
    if (!bound) return;
    try {
      this.unbind(desc, bound);
    } catch {
      // unbind clears the bookkeeping before it calls into the target.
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
      minimumPixelSize: entry.minimumPixelSize,
    };
  }
}
