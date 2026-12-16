import ThreeView, {
  MeshDesc,
  applyInstanceMotion,
  setupMaterialForMRT,
  type MeshConfig,
  type MotionBinding,
  type MotionTarget,
  type ViewContext,
} from "@navaramap/three";
import { BoxGeometry, InstancedMesh, ShaderMaterial } from "three";

export type ChunklessConfig = MeshConfig & {
  /** Most instances it can draw. */
  chunkless?: { capacity: number };
};

/**
 * A motion target whose vertex shader is written without three's chunks: it
 * projects through `modelViewMatrix` and `instanceMatrix` itself.
 * `setupMaterialForMRT` adds `#include <common>` to it.
 */
export class ChunklessMeshDesc
  extends MeshDesc<ChunklessConfig, MeshConfig, InstancedMesh>
  implements MotionTarget
{
  private undo?: () => void;
  private readonly capacity: number;

  constructor(view: ThreeView, ctx: ViewContext, config: ChunklessConfig) {
    super(view, ctx, config);
    this.capacity = config.chunkless?.capacity ?? 0;
  }

  createMesh(): InstancedMesh {
    const capacity = this.capacity;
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
    // Longer ahead (+Z), standing on the ground (+Y up).
    const geometry = new BoxGeometry(2, 2, 6).translate(0, 1, 0);
    const mesh = new InstancedMesh(geometry, material, capacity);
    mesh.count = 0;
    return mesh;
  }

  bindMotion(binding: MotionBinding | undefined): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this._instance;
    if (!mesh) return;
    // Without a motion it has no instances of its own.
    mesh.count = 0;
    if (!binding) return;
    mesh.count = binding.objects.length;
    this.undo = applyInstanceMotion([mesh], binding, {
      radius: 3,
      minimumPixelSize: 6,
      label: this.id,
    });
  }

  onDestroy(): void {
    this.undo?.();
    this.undo = undefined;
    const mesh = this._instance;
    super.onDestroy();
    mesh?.geometry.dispose();
    (mesh?.material as ShaderMaterial | undefined)?.dispose();
    // Frees the instance matrices' buffer.
    mesh?.dispose();
  }
}
