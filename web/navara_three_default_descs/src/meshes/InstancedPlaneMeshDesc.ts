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
  Color as ThreeColor,
  InstancedMesh as ThreeInstancedMesh,
  MeshLambertMaterial,
  PlaneGeometry,
  Vector3,
} from "three";

const _tempColor = new ThreeColor();

/** Per-instance configuration for a single plane. */
export type PlaneChildConfig = InstancedChildConfig & {
  /** Plane width (X-axis). Encoded as scale in the instance matrix. */
  width?: number;
  /** Plane height (Y-axis). Encoded as scale in the instance matrix. */
  height?: number;
  /** Per-instance color. */
  color?: Color;
};

/** Shared properties for all plane instances. Segment counts are baked into the shared geometry. */
export type SharedPlaneConfig = {
  widthSegments?: number;
  heightSegments?: number;
  color?: Color;
  emissiveColor?: Color;
  emissiveIntensity?: number;
  opacity?: number;
  transparent?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
  effectIds?: string[];
};

export type PlanesDescription = SharedPlaneConfig & {
  children?: PlaneChildConfig[];
  /**
   * While a motion moves the planes: each one's place in its object's frame
   * (+Y up, +Z ahead, +X to its left), size and color. An object's own
   * `color` replaces the color given here.
   */
  motionInstance?: PlaneChildConfig;
  /** While a motion moves the planes: smallest diameter on screen in pixels. */
  minimumPixelSize?: number;
};

type Description = {
  planes?: PlanesDescription;
};

export type InstancedPlaneMeshConfig = InstancedMeshConfig &
  Description & { pickable?: boolean };

export type InstancedPlaneMeshUpdate = InstancedMeshUpdate & Description;

function createPlanesGeometry(
  cfg: PlanesDescription | undefined,
): PlaneGeometry {
  return new PlaneGeometry(
    1,
    1,
    cfg?.widthSegments ?? 1,
    cfg?.heightSegments ?? 1,
  );
}

function createPlanesMaterial(
  cfg: PlanesDescription | undefined,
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

/** Each plane's size, as the scale of its instance, and color. */
const PLANE_LAYOUT = {
  scale: (config, target) => {
    const s = config.scale;
    target.set(
      (config.width ?? 1) * (s?.x ?? 1),
      (config.height ?? 1) * (s?.y ?? 1),
      s?.z ?? 1,
    );
  },
  color: (config) => {
    if (!config.color) return undefined;
    return _tempColor.set(config.color.raw);
  },
} satisfies InstanceLayout<PlaneChildConfig>;

/**
 * What an {@link InstancedPlaneMeshDesc} draws: its `createMesh()` builds it from
 * these parts, so a test builds the same without a view.
 */
export function createInstancedPlanes(
  config: InstancedPlaneMeshConfig,
): ThreeInstancedMesh<PlaneGeometry, MeshLambertMaterial> {
  const cfg = config.planes;
  return createInstancedMesh(
    createPlanesGeometry(cfg),
    createPlanesMaterial(cfg),
    cfg?.children ?? [],
    PLANE_LAYOUT,
  );
}

export class InstancedPlaneMeshDesc
  extends InstancedMeshDesc<
    PlaneGeometry,
    MeshLambertMaterial,
    InstancedPlaneMeshConfig,
    InstancedPlaneMeshUpdate,
    PlaneChildConfig
  >
  implements MotionTarget
{
  private config: InstancedPlaneMeshConfig;
  private pickWrapper?: PickableInstancedMeshWrapper;
  private motionBinding?: MotionBinding;

  constructor(
    view: ThreeView,
    ctx: ViewContext,
    config: InstancedPlaneMeshConfig,
  ) {
    if (config.planes?.effectIds) {
      config.effectIds = config.planes.effectIds;
    }
    super(view, ctx, config);
    this.config = config;
  }

  get batchIds(): readonly number[] {
    return this.pickWrapper?.batchIds ?? [];
  }

  /** Moves one instance per object of `binding`; `undefined` draws `children` again. */
  bindMotion(binding: MotionBinding | undefined): void {
    this.motionBinding = binding;
    this.moveInstances(binding, this.planesConfig?.motionInstance ?? {}, {
      minimumPixelSize: this.planesConfig?.minimumPixelSize,
      batchIds: this.pickWrapper ? () => this.batchIds : undefined,
    });
  }

  private get planesConfig(): PlanesDescription | undefined {
    return this.config.planes;
  }

  protected getChildConfigs(): PlaneChildConfig[] {
    return this.planesConfig?.children ?? [];
  }

  protected createGeometry(): PlaneGeometry {
    return createPlanesGeometry(this.planesConfig);
  }

  protected createMaterial(): MeshLambertMaterial {
    return createPlanesMaterial(this.planesConfig);
  }

  protected override getInstanceScale(
    config: PlaneChildConfig,
    target: Vector3,
  ): void {
    PLANE_LAYOUT.scale(config, target);
  }

  protected getInstanceColor(config: PlaneChildConfig): ThreeColor | undefined {
    return PLANE_LAYOUT.color(config);
  }

  override onCreate(): void {
    super.onCreate();

    const mesh = this.raw;
    const cfg = this.planesConfig;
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
    newMesh: ThreeInstancedMesh<PlaneGeometry, MeshLambertMaterial>,
  ): void {
    this.pickWrapper?.syncMesh(newMesh);
  }

  onUpdateConfig(updates: InstancedPlaneMeshUpdate): void {
    if (updates.planes !== undefined && this.raw) {
      const u = updates.planes;

      const material = this.raw.material;
      if (u.color !== undefined) material.color.set(u.color.raw);
      if (u.emissiveColor !== undefined)
        material.emissive.set(u.emissiveColor.raw);
      if (u.emissiveIntensity !== undefined)
        material.emissiveIntensity = u.emissiveIntensity;
      if (u.opacity !== undefined) material.opacity = u.opacity;
      if (u.transparent !== undefined) {
        material.transparent = u.transparent;
        material.needsUpdate = true;
      }
      if (u.castShadow !== undefined) this.raw.castShadow = u.castShadow;
      if (u.receiveShadow !== undefined)
        this.raw.receiveShadow = u.receiveShadow;

      if (u.children !== undefined && !this.movedByMotion) {
        this.replaceAll(u.children);
      }

      if (u.effectIds !== undefined) {
        updates.effectIds = u.effectIds;
      }

      this.config.planes = {
        ...this.config.planes,
        ...u,
      };

      if (
        this.motionBinding &&
        (u.motionInstance !== undefined || u.minimumPixelSize !== undefined)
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
