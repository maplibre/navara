import {
  Mesh,
  SkinnedMesh,
  Texture,
  type Material,
  type Object3D,
} from "three";

/**
 * Frees what a loaded glTF scene holds on the GPU: geometries, materials
 * with their textures, the materials of its shadow maps, and skeletons. A
 * scene the loader returned shares none of them with another load.
 */
export function disposeModel(scene: Object3D): void {
  scene.traverse((object) => {
    const { geometry, material } = object as Partial<Mesh>;
    geometry?.dispose();
    for (const m of [material ?? []].flat()) disposeMaterial(m);
    object.customDepthMaterial?.dispose();
    if (object instanceof SkinnedMesh) object.skeleton.dispose();
  });
}

function disposeMaterial(material: Material): void {
  for (const value of Object.values(material)) {
    if (value instanceof Texture) value.dispose();
  }
  material.dispose();
}
