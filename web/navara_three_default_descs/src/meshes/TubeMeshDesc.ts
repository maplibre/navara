import type ThreeView from "@navaramap/three";
import {
  type XYZ,
  Color,
  MeshDescWithSelectiveEffect,
  PickableMeshWrapper,
  type MeshConfigWithSelectiveEffect,
  type MeshUpdateWithSelectiveEffect,
  type ViewContext,
  type CustomObject3DEventMap,
  setupSelectiveEffectUniforms,
} from "@navaramap/three";
import {
  CatmullRomCurve3,
  Mesh,
  MeshLambertMaterial,
  TubeGeometry,
  Vector3,
  type Object3DEventMap,
} from "three";

type TubeMeshEventMap = Object3DEventMap & CustomObject3DEventMap;

type Description = {
  tube?: {
    points?: XYZ[];
    tubularSegments?: number;
    radius?: number;
    radialSegments?: number;
    closed?: boolean;
    tension?: number;
    color?: Color;
    emissiveColor?: Color;
    emissiveIntensity?: number;
    opacity?: number;
    transparent?: boolean;
    castShadow?: boolean;
    receiveShadow?: boolean;
    effectIds?: string[];
  };
};

export type TubeMeshConfig = MeshConfigWithSelectiveEffect &
  Description & { pickable?: boolean };

export type TubeMeshUpdate = MeshUpdateWithSelectiveEffect & Description;

/**
 * What a {@link TubeMeshDesc} draws: its `createMesh()` builds it here, so a
 * test builds the same without a view.
 */
export function createTubeMesh(
  config: TubeMeshConfig,
): Mesh<TubeGeometry, MeshLambertMaterial, TubeMeshEventMap> {
  const cfg = config.tube;
  if (!cfg) {
    throw new Error("TubeMesh configuration is required");
  }

  if (!cfg.points || cfg.points.length < 2) {
    throw new Error("TubeMesh requires points array with at least 2 points");
  }

  // Create geometry from points
  const vector3Points = cfg.points.map((p) => new Vector3(p.x, p.y, p.z));
  const curve = new CatmullRomCurve3(vector3Points);
  curve.tension = cfg.tension ?? 0.5;

  const geometry = new TubeGeometry(
    curve,
    cfg.tubularSegments ?? 64,
    cfg.radius ?? 1,
    cfg.radialSegments ?? 8,
    cfg.closed ?? false,
  );

  // Create material from properties
  const colorValue = cfg.color ?? new Color().setStyle("#ffffff");
  const emissiveColorValue = cfg.emissiveColor ? cfg.emissiveColor.raw : 0;
  const material = new MeshLambertMaterial({
    color: colorValue.raw,
    emissive: emissiveColorValue,
    emissiveIntensity: cfg.emissiveIntensity ?? 0,
    opacity: cfg.opacity ?? 1,
    transparent: cfg.transparent ?? false,
  });

  // Set up selective effect uniforms
  setupSelectiveEffectUniforms(material);

  const mesh = new Mesh<TubeGeometry, MeshLambertMaterial, TubeMeshEventMap>(
    geometry,
    material,
  );

  mesh.castShadow = cfg.castShadow ?? false;
  mesh.receiveShadow = cfg.receiveShadow ?? false;
  return mesh;
}

export class TubeMeshDesc extends MeshDescWithSelectiveEffect<
  TubeMeshConfig,
  TubeMeshUpdate,
  Mesh<TubeGeometry, MeshLambertMaterial, TubeMeshEventMap>
> {
  private config: TubeMeshConfig;
  private pickWrapper?: PickableMeshWrapper;

  constructor(view: ThreeView, ctx: ViewContext, config: TubeMeshConfig) {
    // Propagate initial effectIds to base MeshDesc
    if (config.tube?.effectIds) {
      config.effectIds = config.tube.effectIds;
    }
    super(view, ctx, config);
    this.config = config;
  }

  /** The batch ID assigned to this mesh when picking is enabled. */
  get batchId(): number | undefined {
    return this.pickWrapper?.batchId;
  }

  createMesh() {
    const mesh = createTubeMesh(this.config);

    // Emit CSM event for shadow map integration
    this.ctx.applyShadowMaterial(mesh.material);

    if (this.config.pickable) {
      this.pickWrapper = new PickableMeshWrapper(mesh, this.ctx);
      this.ctx.registerPickableMesh(this.id, this.pickWrapper);
    }

    return mesh;
  }

  onUpdateConfig(updates: TubeMeshUpdate): void {
    if (updates.tube && this._instance) {
      const cfg = updates.tube;
      const origin = this.config.tube;

      // Update geometry if points or parameters changed
      if (
        cfg.points ||
        cfg.tubularSegments !== undefined ||
        cfg.radius !== undefined ||
        cfg.radialSegments !== undefined ||
        cfg.closed !== undefined ||
        cfg.tension !== undefined
      ) {
        let curve: CatmullRomCurve3;
        if (cfg.points && cfg.points.length >= 2) {
          this._instance.geometry.dispose();

          const vector3Points = cfg.points.map(
            (p) => new Vector3(p.x, p.y, p.z),
          );
          curve = new CatmullRomCurve3(vector3Points);
          curve.tension = cfg.tension ?? 0.5;
        } else {
          curve = this._instance.geometry.parameters.path as CatmullRomCurve3;
          curve.tension = cfg.tension ?? curve.tension;
        }

        this._instance.geometry = new TubeGeometry(
          curve,
          cfg.tubularSegments ?? origin?.tubularSegments,
          cfg.radius ?? origin?.radius,
          cfg.radialSegments ?? origin?.radialSegments,
          cfg.closed ?? origin?.closed,
        );

        // Update the stored config with the new values
        if (origin) {
          Object.assign(origin, cfg);
        }
      }

      // Update material if material properties changed
      if (
        cfg.color !== undefined ||
        cfg.emissiveColor !== undefined ||
        cfg.emissiveIntensity !== undefined ||
        cfg.opacity !== undefined ||
        cfg.transparent !== undefined
      ) {
        const material = this._instance.material;
        if (cfg.color !== undefined) {
          const colorValue = cfg.color.raw;
          material.color.set(colorValue);
        }
        if (cfg.emissiveColor !== undefined) {
          material.emissive.set(cfg.emissiveColor.raw);
        }
        if (cfg.emissiveIntensity !== undefined) {
          material.emissiveIntensity = cfg.emissiveIntensity;
        }
        if (cfg.opacity !== undefined) material.opacity = cfg.opacity;
        if (cfg.transparent !== undefined)
          material.transparent = cfg.transparent;
        material.needsUpdate = true;
      }

      if (cfg.castShadow !== undefined) {
        this._instance.castShadow = cfg.castShadow;
      }

      if (cfg.receiveShadow !== undefined) {
        this._instance.receiveShadow = cfg.receiveShadow;
      }

      // Propagate effectIds to base MeshDesc
      if (cfg.effectIds !== undefined) {
        updates.effectIds = cfg.effectIds;
      }

      this.emit("needsUpdate");
    }

    super.onUpdateConfig(updates);
  }

  protected disposeMesh(): void {
    if (this._instance) {
      this.ctx.removeShadowMaterial(this._instance.material);
      this._instance.geometry.dispose();
      this._instance.material.dispose();

      this._instance = undefined;
    }
  }

  override onDestroy(): void {
    if (this.pickWrapper) {
      this.ctx.unregisterPickableMesh(this.id);
      this.pickWrapper = undefined;
    }
    super.onDestroy();
  }
}
