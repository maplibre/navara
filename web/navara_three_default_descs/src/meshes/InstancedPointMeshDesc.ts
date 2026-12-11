import type { XYZ } from "@navaramap/core";
import type ThreeView from "@navaramap/three";
import {
  createInstancedSpriteMaterialEnhancer,
  degreeToRadian,
  encodePositionRTE,
  MeshDesc,
  registerBatchedMaterial,
  SPRITE_BATCH_SUPPORT,
  updateBatchAttribute,
  type Color,
  type MeshConfig,
  type MeshUpdate,
  type MotionBinding,
  type MotionTarget,
  type PassKey,
  type PickableMesh,
  type ViewContext,
} from "@navaramap/three";
import {
  BufferAttribute,
  Color as ThreeColor,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  ShaderMaterial,
  Vector2,
  Vector3,
  type Object3D,
  type PerspectiveCamera,
} from "three";

/** One point of `children`. */
export type PointChildConfig = {
  /** ECEF position in meters. */
  position?: XYZ;
  /** Color of the point. Default: the `points` color. */
  color?: Color;
};

export type PointsDescription = {
  /** Color of every point without its own. Default white. */
  color?: Color;
  /** Diameter on screen in pixels. Default 8. */
  pixelSize?: number;
  /** The points drawn while no motion moves them. */
  children?: PointChildConfig[];
};

type Description = { points?: PointsDescription };
export type InstancedPointMeshConfig = MeshConfig &
  Description & { pickable?: boolean };
export type InstancedPointMeshUpdate = MeshUpdate & Description;

const _size = new Vector2();
const _position = new Vector3();
const _high = new Vector3();
const _low = new Vector3();

function quadGeometry(): InstancedBufferGeometry {
  const geometry = new InstancedBufferGeometry();
  geometry.setAttribute(
    "position",
    new BufferAttribute(
      new Float32Array([
        -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
      ]),
      3,
    ),
  );
  geometry.setAttribute(
    "uv",
    new BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2),
  );
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
}

type SpritePointsInput = {
  count: number;
  /** Where the points are: their ECEF positions, or a motion's objects. */
  place:
    { positions: readonly (XYZ | undefined)[] } | { binding: MotionBinding };
  batchIds: readonly number[];
  /** Linear RGB per point, `undefined` for the style color. */
  colors: readonly ([number, number, number] | undefined)[];
  style: { color: number; pixelSize: number };
};

/** Circles drawn by the vector layer's point shader. */
class SpritePoints
  extends Mesh<InstancedBufferGeometry, ShaderMaterial>
  implements PickableMesh
{
  private enhancer: ReturnType<typeof createInstancedSpriteMaterialEnhancer>;

  constructor(ctx: ViewContext, input: SpritePointsInput) {
    const geometry = quadGeometry();
    const n = input.count;
    geometry.instanceCount = n;
    const ramp = new Float32Array(n);
    for (let i = 0; i < n; i++) ramp[i] = i;
    geometry.setAttribute(
      "instanceBatchID",
      new InstancedBufferAttribute(new Float32Array(input.batchIds), 1),
    );
    geometry.setAttribute("_batchid", new InstancedBufferAttribute(ramp, 1));
    geometry.setAttribute(
      "instanceDeclutterHide",
      new InstancedBufferAttribute(new Float32Array(n), 1),
    );

    const material = new ShaderMaterial();
    super(geometry, material);
    this.frustumCulled = false;

    const place = input.place;
    let motionKey = "";
    if ("binding" in place) {
      const shader = place.binding.shader;
      geometry.setAttribute(
        "nvr_motionObject",
        new InstancedBufferAttribute(
          new Float32Array(place.binding.objects),
          1,
        ),
      );
      material.userData.defines = { USE_MOTION: 1, ...shader.defines };
      motionKey = `_nvr_motion|${shader.cacheKey}`;
    } else {
      const high = new Float32Array(n * 3);
      const low = new Float32Array(n * 3);
      place.positions.forEach((p, i) => {
        _position.set(p?.x ?? 0, p?.y ?? 0, p?.z ?? 0);
        encodePositionRTE(_position, _high, _low);
        _high.toArray(high, i * 3);
        _low.toArray(low, i * 3);
      });
      geometry.setAttribute(
        "instancePositionHIGH",
        new InstancedBufferAttribute(high, 3),
      );
      geometry.setAttribute(
        "instancePositionLOW",
        new InstancedBufferAttribute(low, 3),
      );
    }

    const enhancer = createInstancedSpriteMaterialEnhancer(material);
    this.enhancer = enhancer;
    enhancer.mount({
      base: {
        useRTE: true,
        billboard: false,
        scale: input.style.pixelSize,
        sizeInMeters: false,
        offsetDepth: true,
        pickable: false,
        transparent: true,
        depthTest: true,
        color: input.style.color,
        opacity: 1,
      },
    });
    const mutates = enhancer.mutates();
    mutates.updateUniforms(material.uniforms, enhancer.states());
    material.uniforms.nvrHorizonMinHeight = ctx.getHorizonMinHeightUniform();

    const cacheKey = enhancer.programCacheKey;
    material.customProgramCacheKey = () => `${cacheKey()}${motionKey}`;
    material.onBeforeCompile = (shader) => {
      enhancer.transformShader(shader);
      if ("binding" in place) {
        Object.assign(shader.uniforms, place.binding.shader.uniforms);
        shader.vertexShader = shader.vertexShader.replace(
          "#pragma nvr_motion",
          place.binding.shader.vertex,
        );
      }
    };

    if (input.colors.some((c) => c)) {
      const batchUniform = registerBatchedMaterial(
        material,
        { ...SPRITE_BATCH_SUPPORT, batchLength: n },
        ctx.getRenderer(),
      );
      enhancer.update({ base: { batchDataTexture: batchUniform } });
      const fallback = new ThreeColor(input.style.color);
      input.colors.forEach((c, i) => {
        updateBatchAttribute(
          material,
          i,
          "color",
          c ?? [fallback.r, fallback.g, fallback.b],
        );
      });
    }

    material.onBeforeRender = (renderer, _scene, camera) => {
      const c = camera as PerspectiveCamera;
      mutates.updateFarPlane(c.far);
      mutates.updateFovRad(degreeToRadian(c.fov));
      mutates.updateScreenHeightPx(
        renderer.getDrawingBufferSize(_size).y / renderer.getPixelRatio(),
      );
      mutates.updateRteUniforms(
        camera.position.x,
        camera.position.y,
        camera.position.z,
        enhancer.states(),
      );
    };
  }

  onBeforePicking(): void {
    this.enhancer.update({ base: { pickable: true } });
  }

  onAfterPicking(): void {
    this.enhancer.update({ base: { pickable: false } });
  }

  getRenderable(): Object3D {
    return this;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

function linear(
  color: Color | undefined,
): [number, number, number] | undefined {
  if (!color) return undefined;
  const c = color.raw;
  return [c.r, c.g, c.b];
}

/**
 * Points of a fixed size on screen, drawn with the vector layer's point
 * shader: at the ECEF positions of `children`, or where a motion places its
 * objects while one moves them.
 */
export class InstancedPointMeshDesc
  extends MeshDesc<InstancedPointMeshConfig, InstancedPointMeshUpdate, Group>
  implements MotionTarget
{
  private config: PointsDescription;
  private pickable: boolean;
  private points?: SpritePoints;
  private binding?: MotionBinding;
  /** Batch id of each point slot, kept across rebuilds. */
  private slotIds: number[] = [];

  constructor(
    view: ThreeView,
    ctx: ViewContext,
    config: InstancedPointMeshConfig,
  ) {
    super(view, ctx, config);
    this.config = config.points ?? {};
    this.pickable = config.pickable ?? false;
  }

  /** Per-point batch ids when picking is enabled. */
  get batchIds(): readonly number[] {
    return this.points ? this.slotIds.slice(0, this.count) : [];
  }

  /** Number of points drawn. */
  get count(): number {
    return this.points?.geometry.instanceCount ?? 0;
  }

  createMesh(): Group {
    return new Group();
  }

  protected override getPassKey(): PassKey {
    return "mrt";
  }

  override onCreate(): void {
    super.onCreate();
    this.build();
  }

  /** Its own shader places the points, so the checks of three's chunks do not apply. */
  override checkMotion(): void {}

  /** Draws one point per object of `binding`; `undefined` draws `children` again. */
  bindMotion(binding: MotionBinding | undefined): void {
    this.binding = binding;
    this.build();
  }

  override onUpdateConfig(updates: InstancedPointMeshUpdate): void {
    super.onUpdateConfig(updates);
    if (!updates.points) return;
    this.config = { ...this.config, ...updates.points };
    this.build();
  }

  override onDestroy(): void {
    this.teardown();
    super.onDestroy();
  }

  private teardown(): void {
    this.ctx.unregisterPickResolver(this.id);
    const points = this.points;
    this.points = undefined;
    if (!points) return;
    if (this.pickable) this.ctx.unregisterPickableMesh(this.id);
    points.removeFromParent();
    points.dispose();
  }

  private build(): void {
    this.teardown();
    const root = this.raw;
    if (!root) return;
    const binding = this.binding;
    const children = this.config.children ?? [];
    const count = binding ? binding.objects.length : children.length;
    if (count > 0) {
      const batchIds = Array.from({ length: count }, (_, i) => {
        if (!this.pickable) return 0;
        this.slotIds[i] ??= this.ctx.genGlobalBatchId() ?? 0;
        return this.slotIds[i];
      });
      const colors = binding
        ? Array.from(binding.objects, (o) => linear(binding.object(o).color))
        : children.map((c) => linear(c.color));
      const points = new SpritePoints(this.ctx, {
        count,
        place: binding
          ? { binding }
          : { positions: children.map((c) => c.position) },
        batchIds,
        colors,
        style: {
          color: this.config.color?.toHex() ?? 0xffffff,
          pixelSize: this.config.pixelSize ?? 8,
        },
      });
      this.points = points;
      root.add(points);
      if (this.pickable) {
        this.ctx.registerPickableMesh(this.id, points);
        if (binding) {
          const slots = new Map<number, number>();
          batchIds.forEach((b, i) => slots.set(b, i));
          this.ctx.registerPickResolver(this.id, (batchId) => {
            const i = slots.get(batchId);
            if (i === undefined) return undefined;
            const object = binding.object(binding.objects[i]);
            return {
              batchId,
              featureId: object.id,
              properties: object.properties,
              layerId: this.id,
            };
          });
        }
      }
    }
    this.requestUpdate();
  }
}
