import type { BaseEventMap, XYZ } from "@navaramap/core";
import {
  BufferGeometry,
  Color as ThreeColor,
  Euler,
  InstancedMesh,
  Material,
  Matrix4,
  Quaternion,
  Vector3,
  type Object3D,
} from "three";
import invariant from "tiny-invariant";

import {
  applyInstanceMotion,
  checkInstanceMotion,
} from "../mesh/instanceMotion";
import type { PickedFeature } from "../type";

import {
  MeshDescWithSelectiveEffect,
  type MeshConfigWithSelectiveEffect,
  type MeshUpdateWithSelectiveEffect,
} from "./MeshDescWithSelectiveEffect";
import type { MotionBinding } from "./MotionDesc";

export type InstancedMeshConfig = MeshConfigWithSelectiveEffect;

/** What a motion's instances need besides the binding. */
export type InstancedMotionOptions = {
  /** Smallest diameter of an instance on screen in pixels. Default 0. */
  minimumPixelSize?: number;
  /** Batch id of each instance, for resolving picks into the motion's objects. */
  batchIds?: () => readonly number[];
};
export type InstancedMeshUpdate = MeshUpdateWithSelectiveEffect;

/**
 * Common transform fields for individual instances within an instanced mesh descriptor.
 * Mirrors the transform fields of `MeshConfig` at the parent level.
 *
 * When `matrix` is provided, it is used directly and `position`, `rotation`, `scale`
 * are ignored.
 */
export type InstancedChildConfig = {
  /** Local position relative to the parent group. */
  position?: XYZ;
  /** Local rotation (Euler angles in radians). */
  rotation?: XYZ;
  /** Local scale. */
  scale?: XYZ;
  /** Pre-computed transform matrix. When set, position/rotation/scale are ignored. */
  matrix?: Matrix4;
};

const DEFAULT_CAPACITY = 64;
const GROWTH_FACTOR = 2;

// Reusable temporaries to avoid per-call allocations
const _position = new Vector3();
const _quaternion = new Quaternion();
const _scale = new Vector3();
const _euler = new Euler();
const _matrix = new Matrix4();
const _defaultColor = new ThreeColor(0xffffff);
const _swapMatrix = new Matrix4();
const _swapColor = new ThreeColor();

/** How an instanced mesh places and colors each instance from its configuration. */
export type InstanceLayout<ChildConfig extends InstancedChildConfig> = {
  /**
   * The instance's matrix; without it, `config.matrix` when set, otherwise
   * composed from `config.position`, `config.rotation` and {@link scale}.
   */
  matrix?: (config: ChildConfig) => Matrix4;
  /** Writes the instance's scale into `target`; without it, `config.scale`. */
  scale?: (config: ChildConfig, target: Vector3) => void;
  /** The instance's color; `undefined`, or no function, draws it white. */
  color?: (config: ChildConfig) => ThreeColor | undefined;
};

/** `config.scale`, 1 on an axis it leaves out. */
function defaultInstanceScale(
  config: InstancedChildConfig,
  target: Vector3,
): void {
  const s = config.scale;
  target.set(s?.x ?? 1, s?.y ?? 1, s?.z ?? 1);
}

/**
 * The instance matrix of `config`: its `matrix` when set, otherwise composed
 * from its `position`, `rotation` and the scale `scale` writes. Returns a
 * matrix the next call overwrites.
 */
function composeMatrixOf<ChildConfig extends InstancedChildConfig>(
  config: ChildConfig,
  scale: (config: ChildConfig, target: Vector3) => void,
): Matrix4 {
  if (config.matrix) return config.matrix;

  const pos = config.position;
  _position.set(pos?.x ?? 0, pos?.y ?? 0, pos?.z ?? 0);

  const rot = config.rotation;
  if (rot) {
    _euler.set(rot.x, rot.y, rot.z);
    _quaternion.setFromEuler(_euler);
  } else {
    _quaternion.identity();
  }

  scale(config, _scale);

  _matrix.compose(_position, _quaternion, _scale);
  return _matrix;
}

/**
 * The `InstancedMesh` an {@link InstancedMeshDesc} draws: one instance per
 * entry of `children`, placed and colored by `layout`, with room for at
 * least 64. Its `createMesh()` builds the mesh here, so a test builds the
 * same without a view.
 */
export function createInstancedMesh<
  TGeometry extends BufferGeometry,
  TMaterial extends Material,
  ChildConfig extends InstancedChildConfig,
>(
  geometry: TGeometry,
  material: TMaterial,
  children: readonly ChildConfig[],
  layout: InstanceLayout<ChildConfig> = {},
): InstancedMesh<TGeometry, TMaterial> {
  const mesh = new InstancedMesh(
    geometry,
    material,
    Math.max(children.length, DEFAULT_CAPACITY),
  );
  mesh.count = children.length;

  for (let i = 0; i < children.length; i++) {
    mesh.setMatrixAt(
      i,
      layout.matrix?.(children[i]) ??
        composeMatrixOf(children[i], layout.scale ?? defaultInstanceScale),
    );
    mesh.setColorAt(i, layout.color?.(children[i]) ?? _defaultColor);
  }

  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

/**
 * Abstract base class for instanced mesh descriptors using GPU instancing via Three.js `InstancedMesh`.
 *
 * All instances share a single geometry and material, rendered in one draw call.
 * Per-instance variation is achieved through `instanceMatrix` (position, rotation, scale)
 * and `instanceColor` (per-instance color).
 *
 * The parent's transform fields (position, scale, rotation, matrix, matrixWorld, geodetic)
 * define the parent coordinate space. Each instance's transform is local to the parent.
 * While a motion moves the instances ({@link moveInstances}), each object's frame
 * replaces `matrix`, `matrixWorld` and `geodetic`, and `position`, `rotation` and
 * `scale` are every instance's matrix in that frame.
 *
 * Subclasses that maintain external per-instance state (e.g. picking batchIds)
 * can override the `onInstance*` lifecycle hooks to stay in sync with
 * `add` / `removeAt` / `clear` / `replaceAll` / capacity grows.
 *
 * @typeParam Config - Descriptor configuration type
 * @typeParam UpdateConfig - Updatable properties type
 * @typeParam ChildConfig - Configuration type for individual instances
 * @typeParam CustomEvent - Additional custom events
 */
export abstract class InstancedMeshDesc<
  TGeometry extends BufferGeometry = BufferGeometry,
  TMaterial extends Material = Material,
  Config extends InstancedMeshConfig = InstancedMeshConfig,
  UpdateConfig extends InstancedMeshUpdate = InstancedMeshUpdate,
  ChildConfig extends InstancedChildConfig = InstancedChildConfig,
  CustomEvent extends BaseEventMap = BaseEventMap,
> extends MeshDescWithSelectiveEffect<
  Config,
  UpdateConfig,
  InstancedMesh<TGeometry, TMaterial>,
  CustomEvent
> {
  protected configs: ChildConfig[] = [];
  private capacity = 0;
  private motion?: {
    binding: MotionBinding;
    undo: () => void;
  };
  /** Lets the motion's own writes through the guard of the instance methods. */
  private writingMotion = false;
  /** The binding {@link checkMotion} accepted for the current mesh, not checked again when moved. */
  private checkedMotion?: MotionBinding;
  /** The last refusal logged, so binding the same motion again does not repeat it. */
  private loggedRefusal?: string;
  /**
   * The instances are a motion's (one per object), set once they replace
   * the descriptor's own and kept until those come back, so a bind that
   * throws after the replacement still gives them back.
   */
  private showsMotionInstances = false;
  /** {@link getInstanceScale}, bound once for {@link composeInstanceMatrix}. */
  private readonly scaleOf = (config: ChildConfig, target: Vector3): void =>
    this.getInstanceScale(config, target);
  /** The subclass's matrix and color, as {@link createInstancedMesh} takes them. */
  private readonly layout: InstanceLayout<ChildConfig> = {
    matrix: (config) => this.composeInstanceMatrix(config),
    color: (config) => this.getInstanceColor(config),
  };

  /** Create the shared geometry for all instances. */
  protected abstract createGeometry(): TGeometry;

  /** Create the shared material for all instances. */
  protected abstract createMaterial(): TMaterial;

  /** Extract the initial array of instance configs from the descriptor config. */
  protected abstract getChildConfigs(): ChildConfig[];

  /** Extract the per-instance color, or undefined if no color. */
  protected abstract getInstanceColor(
    config: ChildConfig,
  ): ThreeColor | undefined;

  /**
   * Compose a Matrix4 encoding position, rotation, and scale for one instance.
   *
   * When `config.matrix` is provided, it is returned directly.
   * Otherwise the matrix is composed from `position`, `rotation`, and scale
   * (computed by {@link getInstanceScale}).
   *
   * Override {@link getInstanceScale} to incorporate geometry-specific dimensions
   * (e.g., width/height/depth for boxes) into the scale.
   */
  protected composeInstanceMatrix(config: ChildConfig): Matrix4 {
    return composeMatrixOf(config, this.scaleOf);
  }

  /**
   * Compute per-instance scale. Override to incorporate geometry-specific
   * dimensions (e.g., width/height/depth) into the scale.
   *
   * The default implementation uses `config.scale` directly.
   */
  protected getInstanceScale(config: ChildConfig, target: Vector3): void {
    defaultInstanceScale(config, target);
  }

  createMesh(): InstancedMesh<TGeometry, TMaterial> {
    const configs = this.getChildConfigs();
    const mesh = createInstancedMesh(
      this.createGeometry(),
      this.createMaterial(),
      configs,
      this.layout,
    );
    this.capacity = mesh.instanceMatrix.count;
    this.configs = [...configs];
    return mesh;
  }

  /** Add a new instance. Returns the index of the added instance. */
  add(config: ChildConfig): number {
    this.assertNotMoved();
    const count = this.raw?.count ?? 0;
    if (count >= this.capacity) {
      this.grow();
    }

    const mesh = this.raw;
    invariant(mesh, "Descriptor must be created before adding instances");

    const index = mesh.count;
    mesh.setMatrixAt(index, this.composeInstanceMatrix(config));
    const color = this.getInstanceColor(config) ?? _defaultColor;
    mesh.setColorAt(index, color);
    mesh.count++;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.configs.push(config);

    this.onInstanceAdded(index);

    this.requestUpdate();
    return index;
  }

  /**
   * Remove an instance by index.
   * Uses swap-with-last for O(1) removal. Order is not preserved.
   */
  removeAt(index: number): void {
    this.assertNotMoved();
    const mesh = this.raw;
    invariant(mesh, "Descriptor must be created before removing instances");

    if (index < 0 || index >= mesh.count) {
      throw new Error(`Index ${index} out of bounds [0, ${mesh.count})`);
    }

    const last = mesh.count - 1;
    if (index !== last) {
      // Swap with last instance
      mesh.getMatrixAt(last, _swapMatrix);
      mesh.setMatrixAt(index, _swapMatrix);

      if (mesh.instanceColor) {
        mesh.getColorAt(last, _swapColor);
        mesh.setColorAt(index, _swapColor);
      }

      this.configs[index] = this.configs[last];
    }

    mesh.count--;
    this.configs.pop();

    this.onInstanceRemoved(index, index === last);

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.requestUpdate();
  }

  /** Update an instance at the given index with partial config. */
  updateAt(index: number, config: Partial<ChildConfig>): void {
    this.assertNotMoved();
    const mesh = this.raw;
    invariant(mesh, "Descriptor must be created before updating instances");

    if (index < 0 || index >= mesh.count) {
      throw new Error(`Index ${index} out of bounds [0, ${mesh.count})`);
    }

    const merged = { ...this.configs[index], ...config };
    mesh.setMatrixAt(index, this.composeInstanceMatrix(merged));
    const color = this.getInstanceColor(merged) ?? _defaultColor;
    mesh.setColorAt(index, color);
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.configs[index] = merged;
    this.requestUpdate();
  }

  /** Remove all instances. */
  clear(): void {
    this.assertNotMoved();
    const mesh = this.raw;
    if (mesh) {
      mesh.count = 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      this.requestUpdate();
    }
    this.configs = [];
    this.onInstancesCleared();
  }

  /**
   * Replace all instances in a single batch. More efficient than `clear()` + `add()` loop
   * because it suppresses per-instance update notifications and emits a single update at the end.
   */
  replaceAll(configs: ChildConfig[]): void {
    this.assertNotMoved();
    const mesh = this.raw;
    invariant(mesh, "Layer must be created before replacing instances");

    // Grow capacity if needed
    while (configs.length > this.capacity) {
      this.grow();
    }

    // Re-read after potential grow() which replaces the mesh
    const currentMesh = this.raw;
    invariant(
      currentMesh,
      "Descriptor must be created before replacing instances",
    );
    currentMesh.count = configs.length;

    for (let i = 0; i < configs.length; i++) {
      currentMesh.setMatrixAt(i, this.composeInstanceMatrix(configs[i]));
      const color = this.getInstanceColor(configs[i]) ?? _defaultColor;
      currentMesh.setColorAt(i, color);
    }

    currentMesh.instanceMatrix.needsUpdate = true;
    if (currentMesh.instanceColor) currentMesh.instanceColor.needsUpdate = true;
    this.configs = [...configs];

    this.onInstancesReplaced(configs.length);

    this.requestUpdate();
  }

  /**
   * Whether a motion moves the instances. Meanwhile the instance methods
   * (`add`, `removeAt`, `updateAt`, `clear`, `replaceAll`) throw.
   */
  get movedByMotion(): boolean {
    return this.motion !== undefined;
  }

  override checkMotion(binding: MotionBinding): void {
    super.checkMotion(binding);
    if (this.raw) this.checkedMotion = binding;
  }

  /**
   * `binding`, or `undefined` when the mesh refuses it. Moved later than
   * `checkMotion` ran (a rebuilt mesh), nothing can throw to the caller, so
   * a refusal is reported.
   */
  private acceptedBinding(
    mesh: Object3D,
    binding: MotionBinding | undefined,
  ): MotionBinding | undefined {
    const checked = this.checkedMotion;
    this.checkedMotion = undefined;
    if (!binding || binding === checked) return binding;
    try {
      checkInstanceMotion(this.ctx, [mesh], binding);
      this.loggedRefusal = undefined;
      return binding;
    } catch (error) {
      const message = `Motion "${binding.motionId}" cannot move mesh "${this.id}":\n${(error as Error).message}`;
      if (message !== this.loggedRefusal) console.error(message);
      this.loggedRefusal = message;
      return undefined;
    }
  }

  /**
   * For a subclass that implements `MotionTarget`: draw one instance per
   * object of `binding`, each placed in its object's frame by the mesh's
   * `position`, `rotation` and `scale` and colored with the object's
   * `color`, or with `undefined`, draw the descriptor's own instances
   * ({@link getChildConfigs}) again.
   */
  protected moveInstances(
    motion: MotionBinding | undefined,
    options: InstancedMotionOptions = {},
  ): void {
    this.stopMotion();
    if (!this.raw) return;
    const binding = this.acceptedBinding(this.raw, motion);
    this.writingMotion = true;
    try {
      if (!binding) {
        // Instances added with `add` stay unless a motion replaced them.
        if (this.showsMotionInstances) {
          this.replaceAll(this.getChildConfigs());
          this.showsMotionInstances = false;
        }
        return;
      }
      this.replaceAll(this.motionInstances(binding));
      this.showsMotionInstances = true;
    } finally {
      this.writingMotion = false;
    }
    const mesh = this.raw;
    mesh.geometry.computeBoundingSphere();
    const undo = applyInstanceMotion([mesh], binding, {
      radius: mesh.geometry.boundingSphere?.radius ?? 0,
      minimumPixelSize: options.minimumPixelSize,
      label: this.id,
    });
    this.motion = { binding, undo };
    if (options.batchIds) {
      const instances = new Map<number, number>();
      options.batchIds().forEach((b, i) => instances.set(b, i));
      this.ctx.registerPickResolver(
        this.id,
        (batchId): PickedFeature | undefined => {
          const i = instances.get(batchId);
          if (i === undefined) return undefined;
          const object = binding.object(binding.objects[i]);
          return {
            batchId,
            featureId: object.id,
            properties: object.properties,
            layerId: this.id,
          };
        },
      );
    }
    this.requestUpdate();
  }

  /** One instance per object of `binding`, by the mesh's transform. */
  private motionInstances(binding: MotionBinding): ChildConfig[] {
    const matrix = this.composeLocalTransform();
    return Array.from(binding.objects, (object) => {
      const color = binding.object(object).color;
      return (color ? { matrix, color } : { matrix }) as ChildConfig;
    });
  }

  override onUpdateConfig(updates: UpdateConfig): void {
    super.onUpdateConfig(updates);
    const mesh = this.raw;
    if (
      !this.motion ||
      !mesh ||
      (updates.position === undefined &&
        updates.rotation === undefined &&
        updates.scale === undefined)
    ) {
      return;
    }
    // In place: `replaceAll` would give the instances new batch ids.
    const matrix = this.composeLocalTransform();
    for (let i = 0; i < mesh.count; i++) mesh.setMatrixAt(i, matrix);
    mesh.instanceMatrix.needsUpdate = true;
    this.configs = this.configs.map((config) => ({ ...config, matrix }));
    this.requestUpdate();
  }

  private stopMotion(): void {
    if (!this.motion) return;
    this.motion.undo();
    this.motion = undefined;
    this.ctx.unregisterPickResolver(this.id);
  }

  private assertNotMoved(): void {
    if (this.motion && !this.writingMotion) {
      throw new Error(
        `Mesh "${this.id}": its instances are moved by motion "${this.motion.binding.motionId}"`,
      );
    }
  }

  /** Number of active instances. */
  get count(): number {
    return this.configs.length;
  }

  // ---------------------------------------------------------------------------
  // Subclass lifecycle hooks — override these to sync external per-instance
  // state (e.g. a PickableInstancedMeshWrapper). Base implementations are
  // intentionally no-ops.
  // ---------------------------------------------------------------------------

  /** Called after a new instance has been appended at `index`. */
  protected onInstanceAdded(_index: number): void {}

  /**
   * Called after an instance at `index` has been removed via swap-with-last.
   * `wasLast` is true if the removed instance was already the last one
   * (no swap happened).
   */
  protected onInstanceRemoved(_index: number, _wasLast: boolean): void {}

  /** Called after all instances have been cleared. */
  protected onInstancesCleared(): void {}

  /** Called after all instances have been replaced; `count` is the new instance count. */
  protected onInstancesReplaced(_count: number): void {}

  /**
   * Called after the underlying `InstancedMesh` has been replaced (capacity grow).
   * `this.raw` already points at the new mesh when this fires.
   */
  protected onInstanceMeshReplaced(
    _newMesh: InstancedMesh<TGeometry, TMaterial>,
  ): void {}

  /**
   * Grow the internal buffers by replacing the InstancedMesh with a larger one.
   * Copies existing instance data to the new mesh.
   */
  private grow(): void {
    const oldMesh = this.raw;
    invariant(oldMesh, "Descriptor must be created before growing");

    const newCapacity = Math.max(
      this.capacity * GROWTH_FACTOR,
      DEFAULT_CAPACITY,
    );
    const oldCount = oldMesh.count;

    const newMesh = new InstancedMesh(
      oldMesh.geometry,
      oldMesh.material,
      newCapacity,
    );
    newMesh.count = oldCount;

    // Copy instance matrices
    const matrix = new Matrix4();
    for (let i = 0; i < oldCount; i++) {
      oldMesh.getMatrixAt(i, matrix);
      newMesh.setMatrixAt(i, matrix);
    }
    newMesh.instanceMatrix.needsUpdate = true;

    // Copy instance colors if they exist
    if (oldMesh.instanceColor) {
      const color = new ThreeColor();
      for (let i = 0; i < oldCount; i++) {
        oldMesh.getColorAt(i, color);
        newMesh.setColorAt(i, color);
      }
      if (newMesh.instanceColor) newMesh.instanceColor.needsUpdate = true;
    }

    // Copy transform and visibility
    newMesh.position.copy(oldMesh.position);
    newMesh.rotation.copy(oldMesh.rotation);
    newMesh.scale.copy(oldMesh.scale);
    newMesh.matrix.copy(oldMesh.matrix);
    newMesh.matrixWorld.copy(oldMesh.matrixWorld);
    newMesh.matrixAutoUpdate = oldMesh.matrixAutoUpdate;
    newMesh.matrixWorldAutoUpdate = oldMesh.matrixWorldAutoUpdate;
    newMesh.visible = oldMesh.visible;
    newMesh.castShadow = oldMesh.castShadow;
    newMesh.receiveShadow = oldMesh.receiveShadow;

    // Swap in scene
    const parent = oldMesh.parent;
    if (parent) {
      parent.remove(oldMesh);
      parent.add(newMesh);
    }

    // Dispose old instance buffers (not geometry/material — they're shared)
    oldMesh.dispose();

    this._instance = newMesh;
    this.capacity = newCapacity;

    this.onInstanceMeshReplaced(newMesh);
  }

  override onDestroy(): void {
    this.stopMotion();
    const mesh = this.raw;
    if (mesh) {
      mesh.geometry.dispose();
      if (Array.isArray(mesh.material)) {
        for (const m of mesh.material) m.dispose();
      } else {
        mesh.material.dispose();
      }
      mesh.dispose();
    }
    this.configs = [];
    super.onDestroy();
  }
}
