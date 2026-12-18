import type ThreeView from "@navaramap/three";
import {
  Color,
  InstancedMeshDesc,
  PickableInstancedMeshWrapper,
  createInstancedMesh,
  type InstanceLayout,
  setupSelectiveEffectUniforms,
  type InstancedChildConfig,
  type InstancedMeshConfig,
  type InstancedMeshUpdate,
  type MotionBinding,
  type MotionTarget,
  type ViewContext,
} from "@navaramap/three";
import {
  BoxGeometry,
  Color as ThreeColor,
  InstancedMesh as ThreeInstancedMesh,
  MeshLambertMaterial,
  Vector3,
} from "three";

const _tempColor = new ThreeColor();

/** Per-instance configuration for a single box. */
export type BoxChildConfig = InstancedChildConfig & {
  /** Box width (X-axis). Encoded as scale in the instance matrix. */
  width?: number;
  /** Box height (Y-axis). Encoded as scale in the instance matrix. */
  height?: number;
  /** Box depth (Z-axis). Encoded as scale in the instance matrix. */
  depth?: number;
  /** Per-instance color. */
  color?: Color;
};

/** Shared material-level properties for all instances. */
export type SharedBoxMaterialConfig = {
  color?: Color;
  emissiveColor?: Color;
  emissiveIntensity?: number;
  opacity?: number;
  transparent?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
  effectIds?: string[];
};

/** The `boxes` config object containing shared material props and children. */
export type BoxesDescription = SharedBoxMaterialConfig & {
  children?: BoxChildConfig[];
  /**
   * While a motion moves the boxes: each one's place in its object's frame
   * (+Y up, +Z ahead, +X to its left), size and color. An object's own
   * `color` replaces the color given here.
   */
  motionInstance?: BoxChildConfig;
  /** While a motion moves the boxes: smallest diameter on screen in pixels. */
  minimumPixelSize?: number;
};

type Description = {
  boxes?: BoxesDescription;
};

export type InstancedBoxMeshConfig = InstancedMeshConfig &
  Description & { pickable?: boolean };

export type InstancedBoxMeshUpdate = InstancedMeshUpdate & Description;

function createBoxesGeometry(): BoxGeometry {
  // Unit box — per-instance dimensions are encoded as scale in instanceMatrix
  return new BoxGeometry(1, 1, 1);
}

function createBoxesMaterial(
  cfg: BoxesDescription | undefined,
): MeshLambertMaterial {
  const colorValue = cfg?.color ?? new Color().setStyle("#ffffff");
  const emissiveColorValue = cfg?.emissiveColor ? cfg.emissiveColor.raw : 0;

  const material = new MeshLambertMaterial({
    color: colorValue.raw,
    emissive: emissiveColorValue,
    emissiveIntensity: cfg?.emissiveIntensity ?? 0,
    opacity: cfg?.opacity ?? 1,
    transparent: cfg?.transparent ?? false,
  });
  setupSelectiveEffectUniforms(material);
  return material;
}

/** Each box's size, as the scale of its instance, and color. */
const BOX_LAYOUT = {
  scale: (config, target) => {
    const s = config.scale;
    target.set(
      (config.width ?? 1) * (s?.x ?? 1),
      (config.height ?? 1) * (s?.y ?? 1),
      (config.depth ?? 1) * (s?.z ?? 1),
    );
  },
  color: (config) => {
    if (!config.color) return undefined;
    return _tempColor.set(config.color.raw);
  },
} satisfies InstanceLayout<BoxChildConfig>;

/**
 * What an {@link InstancedBoxMeshDesc} draws: its `createMesh()` builds it from
 * these parts, so a test builds the same without a view.
 */
export function createInstancedBoxes(
  config: InstancedBoxMeshConfig,
): ThreeInstancedMesh<BoxGeometry, MeshLambertMaterial> {
  const cfg = config.boxes;
  return createInstancedMesh(
    createBoxesGeometry(),
    createBoxesMaterial(cfg),
    cfg?.children ?? [],
    BOX_LAYOUT,
  );
}

export class InstancedBoxMeshDesc
  extends InstancedMeshDesc<
    BoxGeometry,
    MeshLambertMaterial,
    InstancedBoxMeshConfig,
    InstancedBoxMeshUpdate,
    BoxChildConfig
  >
  implements MotionTarget
{
  private config: InstancedBoxMeshConfig;
  private pickWrapper?: PickableInstancedMeshWrapper;
  private motionBinding?: MotionBinding;

  constructor(
    view: ThreeView,
    ctx: ViewContext,
    config: InstancedBoxMeshConfig,
  ) {
    // Propagate effectIds to base class
    if (config.boxes?.effectIds) {
      config.effectIds = config.boxes.effectIds;
    }
    super(view, ctx, config);
    this.config = config;
  }

  /** Per-instance batch IDs when picking is enabled. */
  get batchIds(): readonly number[] {
    return this.pickWrapper?.batchIds ?? [];
  }

  /** Moves one instance per object of `binding`; `undefined` draws `children` again. */
  bindMotion(binding: MotionBinding | undefined): void {
    this.motionBinding = binding;
    this.moveInstances(binding, this.boxesConfig?.motionInstance ?? {}, {
      minimumPixelSize: this.boxesConfig?.minimumPixelSize,
      batchIds: this.pickWrapper ? () => this.batchIds : undefined,
    });
  }

  private get boxesConfig(): BoxesDescription | undefined {
    return this.config.boxes;
  }

  protected getChildConfigs(): BoxChildConfig[] {
    return this.boxesConfig?.children ?? [];
  }

  protected createGeometry(): BoxGeometry {
    return createBoxesGeometry();
  }

  protected createMaterial(): MeshLambertMaterial {
    return createBoxesMaterial(this.boxesConfig);
  }

  protected override getInstanceScale(
    config: BoxChildConfig,
    target: Vector3,
  ): void {
    BOX_LAYOUT.scale(config, target);
  }

  protected getInstanceColor(config: BoxChildConfig): ThreeColor | undefined {
    return BOX_LAYOUT.color(config);
  }

  override onCreate(): void {
    super.onCreate();

    const mesh = this.raw;
    const cfg = this.boxesConfig;
    if (mesh) {
      mesh.castShadow = cfg?.castShadow ?? false;
      mesh.receiveShadow = cfg?.receiveShadow ?? false;
      this.ctx.applyShadowMaterial(mesh.material);

      if (this.config.pickable) {
        this.pickWrapper = new PickableInstancedMeshWrapper(
          mesh,
          this.count,
          this.ctx,
        );
        this.ctx.registerPickableMesh(this.id, this.pickWrapper);
      }
    }
  }

  protected override onInstanceAdded(_index: number): void {
    this.pickWrapper?.addInstance();
  }

  protected override onInstanceRemoved(index: number, _wasLast: boolean): void {
    this.pickWrapper?.removeInstanceAt(index);
  }

  protected override onInstancesCleared(): void {
    this.pickWrapper?.clearInstances();
  }

  protected override onInstancesReplaced(count: number): void {
    this.pickWrapper?.replaceAll(count);
  }

  protected override onInstanceMeshReplaced(
    newMesh: ThreeInstancedMesh<BoxGeometry, MeshLambertMaterial>,
  ): void {
    this.pickWrapper?.syncMesh(newMesh);
  }

  onUpdateConfig(updates: InstancedBoxMeshUpdate): void {
    if (updates.boxes !== undefined && this.raw) {
      const boxesUpdate = updates.boxes;

      // Update shared material properties
      const material = this.raw.material;
      if (boxesUpdate.color !== undefined) {
        material.color.set(boxesUpdate.color.raw);
      }
      if (boxesUpdate.emissiveColor !== undefined) {
        material.emissive.set(boxesUpdate.emissiveColor.raw);
      }
      if (boxesUpdate.emissiveIntensity !== undefined) {
        material.emissiveIntensity = boxesUpdate.emissiveIntensity;
      }
      if (boxesUpdate.opacity !== undefined) {
        material.opacity = boxesUpdate.opacity;
      }
      if (boxesUpdate.transparent !== undefined) {
        material.transparent = boxesUpdate.transparent;
        material.needsUpdate = true;
      }
      if (boxesUpdate.castShadow !== undefined) {
        this.raw.castShadow = boxesUpdate.castShadow;
      }
      if (boxesUpdate.receiveShadow !== undefined) {
        this.raw.receiveShadow = boxesUpdate.receiveShadow;
      }

      // Replace all instances if children provided
      if (boxesUpdate.children !== undefined && !this.movedByMotion) {
        this.replaceAll(boxesUpdate.children);
      }

      // Propagate effectIds to base class
      if (boxesUpdate.effectIds !== undefined) {
        updates.effectIds = boxesUpdate.effectIds;
      }

      // Update stored config
      this.config.boxes = {
        ...this.config.boxes,
        ...boxesUpdate,
      };

      if (
        this.motionBinding &&
        (boxesUpdate.motionInstance !== undefined ||
          boxesUpdate.minimumPixelSize !== undefined)
      ) {
        this.bindMotion(this.motionBinding);
      }
    }

    super.onUpdateConfig(updates);
  }

  override onDestroy(): void {
    if (this.pickWrapper) {
      this.ctx.unregisterPickableMesh(this.id);
      this.pickWrapper = undefined;
    }
    if (this.raw) {
      this.ctx.removeShadowMaterial(this.raw.material);
    }
    super.onDestroy();
  }
}
