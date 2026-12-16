import ThreeView, {
  MeshDesc,
  applyInstanceMotion,
  setupMaterialForMRT,
  type MeshConfig,
  type MotionBinding,
  type MotionTarget,
  type ViewContext,
} from "@navaramap/three";
import {
  BoxGeometry,
  InstancedMesh,
  LineDashedMaterial,
  Matrix4,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  MeshMatcapMaterial,
  MeshNormalMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshToonMaterial,
  PointsMaterial,
  ShaderMaterial,
  ShadowMaterial,
  SpriteMaterial,
  type Material,
} from "three";

import { AHEAD, BOX } from "./objects";

const COLOR = 0xffd400;

/** The vertex shader the motion docs show for a ShaderMaterial. */
function minimal(): ShaderMaterial {
  const material = new ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      void main() {
        vNormal = normalize(normalMatrix * mat3(instanceMatrix) * normal);
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vNormal;
      void main() {
        float light = 0.4 + 0.6 * max(dot(normalize(vNormal), vec3(0.0, 0.0, 1.0)), 0.0);
        gl_FragColor = vec4(vec3(0.2, 0.8, 1.0) * light, 1.0);
      }`,
  });
  setupMaterialForMRT(material, { normal: "vNormal" });
  return material;
}

/**
 * One material per `ShaderLib` entry a mesh can be drawn with, by the entry,
 * and the docs' minimal `ShaderMaterial`.
 */
export const MATERIALS = {
  basic: () => new MeshBasicMaterial({ color: COLOR }),
  lambert: () => new MeshLambertMaterial({ color: COLOR }),
  phong: () => new MeshPhongMaterial({ color: COLOR }),
  standard: () => new MeshStandardMaterial({ color: COLOR }),
  physical: () => new MeshPhysicalMaterial({ color: COLOR }),
  toon: () => new MeshToonMaterial({ color: COLOR }),
  matcap: () => new MeshMatcapMaterial({ color: COLOR }),
  normal: () => new MeshNormalMaterial(),
  depth: () => new MeshDepthMaterial(),
  shadow: () => new ShadowMaterial(),
  points: () => new PointsMaterial({ color: COLOR }),
  dashed: () => new LineDashedMaterial({ color: COLOR }),
  sprite: () => new SpriteMaterial({ color: COLOR }),
  minimal,
} satisfies Record<string, () => Material>;

export type MaterialName = keyof typeof MATERIALS;

/** `ShaderLib` entries no moved mesh is drawn with, and why. */
export const NOT_TARGETS: Record<string, string> = {
  distance:
    "three draws it only in a point light's shadow pass, which sets the light it reads; a motion does not follow point lights' shadows",
  line: "three-stdlib's LineMaterial, drawn by Line2, not an InstancedMesh",
  background: "draws the scene's background texture",
  backgroundCube: "draws the scene's background cube map",
  cube: "draws a cube map onto a CubeCamera's box",
  equirect: "draws an equirectangular map onto a CubeCamera's box",
};

export type MaterialConfig = MeshConfig & {
  material?: { name: MaterialName; capacity: number };
};

/** Boxes drawn with the material named in the config, moved by a motion. */
export class MaterialMeshDesc
  extends MeshDesc<MaterialConfig, MeshConfig, InstancedMesh>
  implements MotionTarget
{
  private undo?: () => void;
  private readonly name: MaterialName;
  private readonly capacity: number;

  constructor(view: ThreeView, ctx: ViewContext, config: MaterialConfig) {
    super(view, ctx, config);
    this.name = config.material?.name ?? "basic";
    this.capacity = config.material?.capacity ?? 0;
  }

  createMesh(): InstancedMesh {
    // Standing on the ground (+Y up), longer ahead (+Z).
    const geometry = new BoxGeometry(
      BOX.width,
      BOX.width,
      BOX.length,
    ).translate(0, BOX.width / 2, 0);
    const mesh = new InstancedMesh(
      geometry,
      MATERIALS[this.name](),
      this.capacity,
    );
    // Each instance's own matrix, which the motion applies in the object's frame.
    const ahead = new Matrix4().makeTranslation(0, 0, AHEAD);
    for (let i = 0; i < this.capacity; i++) mesh.setMatrixAt(i, ahead);
    mesh.castShadow = true;
    mesh.count = 0;
    return mesh;
  }

  bindMotion(binding: MotionBinding | undefined): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this._instance;
    if (!mesh) return;
    mesh.count = 0;
    if (!binding) return;
    mesh.count = binding.objects.length;
    this.undo = applyInstanceMotion([mesh], binding, {
      radius: AHEAD + BOX.length / 2,
      label: this.id,
    });
  }

  onDestroy(): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this._instance;
    super.onDestroy();
    mesh?.geometry.dispose();
    (mesh?.material as Material | undefined)?.dispose();
    mesh?.dispose();
  }
}
